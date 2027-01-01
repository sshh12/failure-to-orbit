/**
 * THE PILOT OF A GOAL, on a craft of a universe: what it sees of its craft, the plan it asks for, and what it does as inputs of the
 * station it sits at. Whoever owns the goals (./agentHost.ts) says when it is stepped and carries out what comes back.
 */
import type { ActionArg } from '@/core/contracts/control';
import type { BodyId, DefLibrary } from '@/core/contracts/defs';
import type { CraftId, PrincipalId } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, Errand, Goal, GoalRecord, Leg, LegOutput, Plan, PlanAnswer, PlanState, PlanWorld, SeenCraft, SeenThing, TimeWish } from '@/core/contracts/plan';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import type { Booking } from '@/core/contracts/things';
import { MAX_CONTROLS_BYTES, packControls } from '@/core/controls/pack';
import type { Vec3 } from '@/core/math/vec3';
import { Flyer, handsFor, seen, stateOf } from '@/plan/flyer';
import { LEGS } from '@/plan/legs';
import { GIVEN_UP } from '@/plan/say';
import { capabilitiesOf } from '@/plan/state';
import type { BodySystem } from '@/sim/bodies/bodySystem';
import type { Profile } from '@/sim/control/stations';
import type { Vessel } from '@/sim/vessel';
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
  /** What may be within `reach` m of a point about a body at a tick and can be run into: craft, but for those joined to `but`, and people on their feet. */
  about(body: BodyId, r: Vec3, tick: number, reach: number, but: CraftId): Iterable<SeenThing>;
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
  /** What it does at another craft; null: nothing. */
  readonly errand: Errand | null;
  /** One look, one word. An exception is this goal's alone. */
  step(look: GoalLook): GoalStep;
  left(look: CraftLook): { time: number; dv: number } | null;
  giveUp(why: string): void;
}

export type Refusal = Extract<PlanAnswer, { ok: false }>;
export const noWay = (reason: string): Refusal => ({ ok: false, reason, missing: [], instead: null });
export const BROKEN = noWay('The way there could not be worked out.');
/** To whoever is not answered any more, for they have asked again. */
export const NEWER = GIVEN_UP.newer;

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

  get errand(): Errand | null {
    return this.flyer.errand;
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
    for (const wish of flyer.step(seen({ ...look, state, caps, body, others: (id) => deps.craft(id, look.tick), about: (reach) => deps.about(state.body, state.r, look.tick, reach, state.craft) }))) {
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

  private fly({ vessel, craft, station, profile }: GoalLook, wants: LegOutput, out: GoalStep): void {
    const { values, opens, presses } = handsFor(wants, vessel, vessel.crafts[craft]!.craftId, station, profile);
    if (values !== null) {
      const packed = new Uint8Array(MAX_CONTROLS_BYTES);
      out.inputs.push({ kind: 'sample', controls: packed.slice(0, packControls(profile.def, values, packed)) });
      out.moves ||= opens;
    }
    for (const { action, arg, moves } of presses) {
      out.moves ||= moves;
      out.inputs.push({ kind: 'act', action, arg });
    }
  }
}

export const secondsOf = (ticks: number): number => ticks / TICKS_PER_SECOND;
export const ticksOf = (s: number): number => s * TICKS_PER_SECOND;
