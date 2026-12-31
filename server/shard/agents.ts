/**
 * THE PILOT OF A GOAL, on a craft of a universe: what it sees of its craft, the plan it asks for, and what it does as inputs of the
 * station it sits at. Whoever owns the goals (./agentHost.ts) says when it is stepped and carries out what comes back.
 */
import type { ActionArg } from '@/core/contracts/control';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CraftId, PrincipalId, SettlementId } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, Goal, GoalRecord, Leg, LegOutput, Plan, PlanAnswer, PlanState, PlanWorld, Resolved, SeenCraft, TimeWish } from '@/core/contracts/plan';
import type { SettlementDoc } from '@/core/contracts/settlement';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { Booking } from '@/core/contracts/things';
import { stepsOf } from '@/core/controls/bind';
import { MAX_CONTROLS_BYTES, packControls } from '@/core/controls/pack';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { Flyer, linkedPort, seen, stateOf } from '@/plan/flyer';
import { LEGS } from '@/plan/legs';
import { capabilitiesOf, portsSeen } from '@/plan/state';
import { groundOf } from '@/plan/world';
import type { BodySystem } from '@/sim/bodies/bodySystem';
import type { Profile } from '@/sim/control/stations';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { inSlot, resolveSlot } from '@/sim/settlement/plan';
import { structureOf, type Vessel } from '@/sim/vessel';
import type { StationRuntime } from '@/sim/vessel/types';

/** Who waits for a plan. Of what was asked for under one name only the last is still wanted. */
export interface PlanTurn {
  name: string;
  /** Nothing flies by it: somebody wants to see what a way would be like. */
  looks: boolean;
}

/** What a plan is made from. */
export type PlanFrom = Parameters<Plan>;
/** The planner. It asks for what a plan is made from when its turn has come. Whoever has a thread to spare for it answers later: the plan is taken when it comes. */
export type Planner = (from: () => PlanFrom | Refusal, turn: PlanTurn) => PlanAnswer | Promise<PlanAnswer>;

/** Who holds which pad, port, slot or stretch of ground, and when. */
export interface Bookings {
  free(place: Booking['place'], span: Booking['span'], by: PrincipalId): boolean;
  /** All a plan needs, in place of what `by` had; a sentence when somebody else has any of it, and then nothing has changed. */
  book(by: PrincipalId, books: readonly Pick<Booking, 'place' | 'span'>[]): string | null;
  release(by: PrincipalId): void;
}

/** Whose memory the ground of a flight is held in. */
export interface GroundLedger {
  /** The ground where these legs lead, in place of what `by` had; false: there is no room for it now. */
  reserve(by: PrincipalId, what: readonly NonNullable<Leg['at']>[]): boolean;
  release(by: PrincipalId): void;
}

export interface PilotDeps {
  defs: DefLibrary;
  /** The universe as somebody sees it: what they have booked themselves is free for them, and what they look at is there, though it stands in a hangar yet. */
  world: (by: PrincipalId, look: CraftLook) => PlanWorld;
  system: BodySystem;
  plan: Planner;
  bookings: Bookings;
  /** The time a plan made at `tick` needs a place for, as that place is booked: a plan counts by the clock of its craft alone. */
  booked(place: Booking['place'], span: Booking['span'], tick: number): Booking['span'];
  ground: GroundLedger;
  /** Has the books of a place enter something for a goal; a sentence when they will not. */
  enter(by: PrincipalId, ask: NonNullable<LegOutput['ask']>): string | null;
  /** Any craft as it is at a tick. */
  craft(id: CraftId, tick: number): SeenCraft | null;
}

/** The craft of a goal as it is at a tick, wherever it is. */
export interface CraftLook {
  vessel: Vessel;
  /** Which of the craft joined together it is. */
  craft: number;
  env: VesselEnvironment;
  tick: number;
}

export interface GoalLook extends CraftLook {
  station: StationRuntime;
  profile: Profile;
  /** Seconds its clock is ahead of everybody's. */
  ahead: number;
}

/** What a socket would bring of a hand, without the number of its station. */
export type GoalWord = { kind: 'sample'; controls: Uint8Array } | { kind: 'act'; action: number; arg: ActionArg };

export interface GoalStep {
  inputs: GoalWord[];
  /** What it does changes the course of the craft: no clock may skip over it. */
  moves: boolean;
  time: TimeWish | null;
  /** The clock tick it wants its next step at; null: a plan has to come first. */
  dueTick: number | null;
  /** Its record says something new. */
  write: boolean;
  /** A plan it has just taken. */
  plan: Extract<PlanAnswer, { ok: true }> | null;
  /** Whether a hand is to press twice now to take over. */
  confirm: boolean;
  end: { kind: 'done' | 'held' | 'failed'; why: string | null } | null;
}

export interface GoalFlight {
  /** A plan has come that no step has taken yet. */
  readonly answered: boolean;
  /** Why it has given up, while it still brings the craft to where it can be left. */
  readonly stopping: string | null;
  /** What is still to be done of its task: of a stay, what is left of it. */
  readonly goal: Goal;
  /** One look, one word. An exception is this goal's alone. */
  step(look: GoalLook): GoalStep;
  left(look: CraftLook): { time: number; dv: number } | null;
  giveUp(why: string): void;
}

export type Refusal = Extract<PlanAnswer, { ok: false }>;
export const noWay = (reason: string): Refusal => ({ ok: false, reason, missing: [], instead: null });
export const BROKEN = noWay('The way there could not be worked out.');
/** To whoever is not answered any more, for they have asked again. */
export const NEWER = 'Something else was asked for since.';

/** Who asks for a plan. `books`: all it needs is booked for them, if they still want it once it is made; false: it is only looked at. */
export interface Asker {
  by: PrincipalId;
  books: false | (() => boolean);
  turn: PlanTurn;
}

const fromOf = (deps: PilotDeps, by: PrincipalId, look: CraftLook, goal: Goal, caps?: Capabilities): PlanFrom => [
  stateOf(look.vessel, look.env, look.tick, look.craft), caps ?? capabilitiesOf(deps.defs, look.vessel, look.craft), deps.world(by, look), goal, look.tick,
];

/** A planner that breaks says no; `broke` hears of it. */
function unbroken(ask: () => PlanAnswer | Promise<PlanAnswer>, broke: (e: unknown) => void): PlanAnswer | Promise<PlanAnswer> {
  const failed = (e: unknown): PlanAnswer => {
    broke(e);
    return BROKEN;
  };
  try {
    const answer = ask();
    return answer instanceof Promise ? answer.catch(failed) : answer;
  } catch (e) {
    return failed(e);
  }
}

/** A plan for `goal` from the craft as it is. */
export function askPlan(deps: PilotDeps, { by, books: wanted, turn }: Asker, look: CraftLook, goal: Goal, broke: (e: unknown) => void, caps?: Capabilities): PlanAnswer | Promise<PlanAnswer> {
  const take = (answer: PlanAnswer): PlanAnswer => {
    if (!answer.ok || !wanted || !wanted()) return answer;
    const { books, legs } = answer.plan;
    const taken = deps.bookings.book(by, books.map((b) => ({ ...b, span: deps.booked(b.place, b.span, look.tick) })));
    if (taken !== null) return noWay(taken);
    return deps.ground.reserve(by, legs.flatMap((l) => l.at ?? [])) ? answer : noWay('There is no room to load the ground there now.');
  };
  return unbroken(() => {
    // (Read at once: until its turn comes the craft flies on.)
    const from = fromOf(deps, by, look, goal, caps);
    const answer = deps.plan(() => from, turn);
    return answer instanceof Promise ? answer.then(take) : take(answer);
  }, broke);
}

/** What a way would be like, for somebody who only looks. To put a ship on its pad takes a third of a pass: it is done when the turn of this look has come, and for the many that are never made not at all. */
export const askLook = (deps: PilotDeps, { by, name }: { by: PrincipalId; name: string }, from: () => { look: CraftLook; goal: Goal } | string, broke: (e: unknown) => void): PlanAnswer | Promise<PlanAnswer> =>
  unbroken(() => deps.plan(() => {
    const at = from();
    return typeof at === 'string' ? noWay(at) : fromOf(deps, by, at.look, at.goal);
  }, { name, looks: true }), broke);

/**
 * Takes a goal up from its record, with the plan it was engaged with or, null, none yet: it asks for one from wherever the craft is.
 * `flies`: whether it is still this one that flies the goal.
 */
export const openGoal = (record: GoalRecord, deps: PilotDeps, first: PlanAnswer | null, broke: (e: unknown) => void, flies: (flight: GoalFlight) => boolean): GoalFlight => new Pilot(record, deps, first, broke, flies);

class Pilot implements GoalFlight {
  private readonly flyer: Flyer;
  private answer: PlanAnswer | null;
  private caps: { of: string; are: Capabilities } | null = null;

  constructor(
    private readonly record: GoalRecord,
    private readonly deps: PilotDeps,
    first: PlanAnswer | null,
    private readonly broke: (e: unknown) => void,
    private readonly flies: (flight: GoalFlight) => boolean,
  ) {
    this.flyer = new Flyer(LEGS, record);
    this.answer = first;
  }

  get answered(): boolean {
    return this.answer !== null;
  }

  get stopping(): string | null {
    return this.flyer.stopping;
  }

  get goal(): Goal {
    return this.flyer.stopping === null ? this.flyer.goal : this.record.tasks[this.record.task]!.goal;
  }

  left(look: CraftLook): { time: number; dv: number } | null {
    return this.flyer.left(stateOf(look.vessel, look.env, look.tick, look.craft));
  }

  giveUp(why: string): void {
    this.flyer.giveUp(why);
  }

  step(look: GoalLook): GoalStep {
    const { flyer, record, deps } = this;
    const out: GoalStep = { inputs: [], moves: false, time: null, dueTick: null, write: false, plan: null, confirm: false, end: null };
    const { leg } = record;
    const { answer } = this;
    if (answer !== null) {
      this.answer = null;
      if (answer.ok) out.plan = answer;
      flyer.take(answer);
    }
    const state = stateOf(look.vessel, look.env, look.tick, look.craft);
    const caps = this.capabilities(look, state);
    const body = deps.system.body(state.body);
    for (const wish of flyer.step(seen({ ...look, state, caps, body, others: (id) => deps.craft(id, look.tick) }))) {
      switch (wish.kind) {
        case 'fly':
          this.fly(look, wish.out, out);
          break;
        case 'plan': {
          // (What it weighs has changed since the last look: how fast it turns goes by that.)
          this.caps = null;
          const asked = askPlan(deps, { by: record.id, books: () => this.flies(this), turn: { name: `${record.id} in flight`, looks: false } }, look, flyer.goal, this.broke, this.capabilities(look, state));
          if (asked instanceof Promise) void asked.then((a) => void (this.answer = a));
          else this.answer = asked;
          break;
        }
        case 'time':
          out.time = wish.ask;
          break;
        case 'ask':
          flyer.told(deps.enter(record.id, wish.ask));
          break;
        case 'done':
          out.end = { kind: 'done', why: null };
          break;
        default:
          out.end = { kind: wish.kind, why: wish.why };
      }
    }
    if (record.leg?.kind !== leg?.kind) record.reason = flyer.stopping;
    out.write = record.leg !== leg;
    out.confirm = flyer.confirm;
    out.dueTick = this.answer !== null ? look.tick : flyer.dueTick();
    return out;
  }

  private capabilities({ vessel, craft }: CraftLook, s: PlanState): Capabilities {
    const of = `${vessel.id} ${vessel.parts.length} ${s.stages.length} ${s.dockedTo}`;
    if (this.caps?.of !== of) this.caps = { of, are: capabilitiesOf(this.deps.defs, vessel, craft) };
    return this.caps.are;
  }

  private fly({ vessel, craft, station, profile }: GoalLook, { channels, setPoints, acts }: LegOutput, out: GoalStep): void {
    const { def } = profile;
    const values = def.channels.map((c, i) => {
      const x = channels[c.id];
      return x === undefined || c.by !== undefined || c.range === 'dir' || station.drivers[profile.groupOf[i]!] !== 'plan' ? station.controls.values[i]! : stepsOf(c, x);
    });
    if (values.some((x, i) => x !== station.controls.values[i])) {
      const packed = new Uint8Array(MAX_CONTROLS_BYTES);
      out.inputs.push({ kind: 'sample', controls: packed.slice(0, packControls(def, values, packed)) });
      out.moves ||= def.channels.some((c, i) => channels[c.id] !== undefined && values[i] !== 0);
    }
    // (What the assist is to keep has a button of its own. The hard stop of a rocket engine has none: its leg closes the lever.)
    const kept = setPoints.flatMap((p) => {
      const button = p.kind === 'value' ? def.actions.find((a) => a.does === 'setPoint' && a.params?.['set'] === p.id) : undefined;
      return button === undefined || p.kind !== 'value' ? [] : [{ action: button.id, arg: { kind: 'number' as const, value: p.value } }];
    });
    for (const act of [...kept, ...acts]) {
      const action = def.actions.findIndex((a) => a.id === act.action);
      if (action < 0) continue;
      let { arg } = act;
      if (act.action === 'undock' && arg.kind === 'part') {
        const key = linkedPort(vessel, vessel.crafts[craft]!.craftId, arg.key);
        if (key === null) continue;
        arg = { kind: 'part', key };
      }
      out.moves ||= def.actions[action]!.authority === 'craft';
      out.inputs.push({ kind: 'act', action, arg });
    }
  }
}

// ------------------------------------------------------------------------------------------------ what a plan may ask of the universe

/** Craft further away than this, m, are in nobody's way. */
const NEAR = 1000;

/** Where a craft is and what it consists of, for a plan that is not its own. `r`, `v`, `q`: about its body, at the tick asked for. */
export interface CraftAt {
  vessel: Vessel;
  craft: number;
  body: string;
  r: Vec3;
  v: Vec3;
  q: Quat;
}

export interface WorldDeps {
  defs: DefLibrary;
  system: BodySystem;
  terrain: TerrainProvider;
  liveTick(): number;
  craftAt(id: CraftId, tick: number): CraftAt | null;
  /** One craft of each vessel that may be within `reach` metres of a point about a body at a tick, but of the one `but` is part of. */
  about(body: string, r: Vec3, tick: number, reach: number, but: CraftId): Iterable<CraftId>;
  /** The town or station of that name as it stands now. */
  town(id: SettlementId): SettlementDoc | null;
  /** Whether nothing stands or lies on the ground within `distance` metres of a place, on whatever clock. */
  empty(body: string, lat: number, lon: number, distance: number): boolean;
  bookings: Pick<Bookings, 'free'>;
}

/** Its centre of mass, by which every distance between two craft is reckoned. */
const middleOf = ({ vessel, r, q }: CraftAt): Vec3 => v3.add(r, quat.rotate(q, vessel.mp.com));

/** A craft as others see it. */
export function seenAs(at: CraftAt): SeenCraft {
  const { vessel, craft, body, v, q } = at;
  const { com } = vessel.mp;
  return { r: middleOf(at), v: v3.add(v, quat.rotate(q, v3.cross(vessel.w, com))), q, w: { ...vessel.w }, body, radius: structureOf(vessel).boundingRadius, ports: portsSeen(vessel, craft) };
}

/** The universe as an argument of the planner, as `by` sees it. */
export function worldOf({ defs, system, terrain, liveTick, craftAt, about, town, empty, bookings }: WorldDeps, by: PrincipalId): PlanWorld {
  /** (Ground that is not in has no height to stand at.) */
  const onGround = (body: string, lat: number, lon: number, heading: number | null): Resolved | null => {
    const def = defs.bodies[body];
    if (!def || !terrain.bodyLoaded(body)) return null;
    const up = dirFromLatLon(lat, lon);
    return { frame: { kind: 'body', body }, p: v3.scale(up, def.radius + terrain.stableHeightAt(body, up, 0)), v: v3.zero(), up, heading, strip: null, moving: false };
  };
  const inOrbit = (id: CraftId, tick: number): Resolved | null => {
    const there = craftAt(id, tick);
    return there && { frame: { kind: 'orbit', body: there.body }, p: there.r, v: there.v, up: v3.normalize(there.r), heading: null, strip: null, moving: true };
  };
  const slotOf = (settlement: SettlementId, id: string, tick: number): Resolved | { wait: string } | null => {
    const doc = town(settlement);
    const plan = doc?.plan == null ? undefined : defs.plans?.[doc.plan];
    const at = doc && plan ? resolveSlot(doc, plan, id, defs.bodies[doc.body]!.radius) : null;
    if (doc === null || at === null) return null;
    const by = inSlot(doc, id);
    if (at.kind === 'ground') {
      const place = onGround(doc.body, at.at.lat, at.at.lon, at.at.heading);
      return place && { ...place, slot: { by, dock: null, orbit: null } };
    }
    if (at.kind === 'port') {
      const place = inOrbit(at.host.craft, tick);
      return place && { ...place, slot: { by, dock: { host: at.host, own: at.own }, orbit: null } };
    }
    if (by === null && at.wait !== null) return { wait: at.wait };
    // (The first piece is what says where on that orbit the station is: until it is there, no point of it is.)
    const { body, altitude, inclinationDeg } = at.orbit;
    const place = by === null ? null : inOrbit(by, tick);
    return { ...(place ?? { frame: { kind: 'orbit', body }, p: v3.zero(), v: v3.zero(), up: v3.unitZ(), heading: null, strip: null, moving: true }), slot: { by, dock: null, orbit: { altitude, incl: inclinationDeg * DEG } } };
  };
  return {
    get liveTick() {
      return liveTick();
    },
    system,
    ground: groundOf(defs, terrain),
    resolve: (at, tick) => {
      if (at.kind === 'slot') return slotOf(at.settlement, at.slot, tick);
      if (at.kind === 'point') return onGround(at.body, at.lat, at.lon, at.heading ?? null);
      const id = at.kind === 'craft' ? at.craft : at.kind === 'port' ? at.key.craft : null;
      return typeof id === 'string' ? inOrbit(id, tick) : null;
    },
    near: (s) => {
      let [nearest, id]: [number, CraftId | null] = [NEAR, null];
      const look = (other: CraftId): void => {
        const there = craftAt(other, s.tick);
        const away = there?.body === s.body ? v3.dist(middleOf(there), s.r) : Infinity;
        if (away < nearest) [nearest, id] = [away, other];
      };
      const stays = (other: CraftId): boolean => other === s.craft || (s.apart !== undefined && (s.dockedTo === null || s.dockedTo === other));
      const left = craftAt(s.craft, s.tick)?.vessel.crafts.find((c) => !stays(c.craftId))?.craftId;
      if (left !== undefined) look(left);
      for (const other of about(s.body, s.r, s.tick, NEAR, s.craft)) look(other);
      return id;
    },
    craft: (id, tick) => {
      const at = craftAt(id, tick);
      return at && seenAs(at);
    },
    empty,
    free: (at, span) => bookings.free(at, span, by),
    record: () => ({ flown: 0, succeeded: 0, dvBias: 0, dvSigma: 0 }),
    route: () => ({ why: 'Nobody knows the roads there yet.' }),
  };
}

export const secondsOf = (ticks: number): number => ticks / TICKS_PER_SECOND;
export const ticksOf = (s: number): number => s * TICKS_PER_SECOND;
