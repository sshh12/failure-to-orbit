/**
 * THE PILOT THAT FLIES A GOAL. It takes a plan, flies its legs by what it sees, and says what it wants; it has no server, no clock and no
 * session, so the goals' desk, practice, the needle that shows a player the way and every test fly alike.
 *
 * Whoever steps it gives what it flies to the station, makes a plan for `goal` from the craft as it is then whenever it asks for one and
 * brings it back with `take`, once for each ask, and carries what it wants of the clock there. `seen` is what it looks at.
 */
import type { ActionArg, ActionDef, SetPoint, StationState } from '@/core/contracts/control';
import type { CraftId, PartKey } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, Envelope, Errand, FlightPlan, Goal, GoalRecord, Guard, Leg, LegModel, LegOutput, PlanAnswer, PlanState, PlanView, SeenCraft, SeenThing, TimeWish } from '@/core/contracts/plan';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import { stepsOf } from '@/core/controls/bind';
import { v3 } from '@/core/math/vec3';
import type { BodyInfo } from '@/sim/bodies';
import { gearMoves } from '@/sim/control/machine';
import type { Profile } from '@/sim/control/stations';
import type { Vessel } from '@/sim/vessel';
import { firesByItself } from '@/sim/vessel/escape';
import { findPart, nameOfPart } from '@/sim/vessel/ids';
import { apsidesOf } from './body';
import type { LegTable } from './legs';
import { list, span, speed } from './say';
import { dvLeft, jointsOf, planStateOf } from './state';

export interface FlyerView extends PlanView {
  /** Of the station: its channels, and their groups in the order of `drivers`. */
  profile: Profile;
  level: string;
  /** Names of the set-points it has. */
  kept: readonly string[];
  /** Somebody sits at controls of the craft: a hand may come at any moment. */
  manned: boolean;
  /** A hand has pressed once where taking over asks for a second press. */
  warned: boolean;
}

export type FlyerWish =
  /** Only when something of it is new. Channels and set-points that are not named stay as they are; a value of NaN takes a set-point away. */
  | { kind: 'fly'; out: LegOutput }
  /** For the books of a place, in the name of whoever gave the goal: their answer comes back with `told`. */
  | { kind: 'ask'; ask: NonNullable<LegOutput['ask']> }
  | { kind: 'plan' }
  /** To park has no end of its own: it is until its next step is due, or somebody comes aboard. */
  | { kind: 'time'; ask: TimeWish }
  | { kind: 'held'; why: string }
  | { kind: 'done' }
  | { kind: 'failed'; why: string };

type End = Extract<FlyerWish, { kind: 'held' | 'done' | 'failed' }>;

interface Flight {
  leg: Leg;
  law: ReturnType<LegModel['fly']>;
  from: number;
  /** By guard: since which tick it has been past its limit. */
  past: Map<string, number>;
}

/** A plan older than this, s, is made anew before its next leg. */
const FRESH = 60;
/** Room a leg's entry is given before the craft is sent back to an earlier one, as a share of the limit. */
const ROOM = 0.2;
/** So many plans in a row that fail or lead no further are enough; s between two of them. */
const MOST_VAIN = 5;
const RETRY = 2;
/** A leg that is begun again before it has flown so long, s, got nowhere. */
const SHORT = 30;
/** The hand has this long, s, to do what the plan needs of it. */
const COUNTDOWN = 6;
/** Between two looks whether the hand still flies where a way leads on, and between two wishes to the clock, s. */
const LOOKS = 1;
const ASKS = 2;
/** Between two looks at a craft that coasts, s; and with somebody at its controls: what they press locks its stack for no longer than half a second. */
const GLANCES = 1;
const WATCHES = 1 / 3;
/** A press of a button has shown by then, s: one that nobody here made was a hand's. */
const SHOWS = 2;
/** What nobody could see move, in the units of a channel; and by kind of set-point, m, m/s, rad. */
const SAME = 0.002;
const SAME_POINT = 0.2;
const SAME_WAY = (0.1 * Math.PI) / 180;

/** Legs with no way back for a moment, near the ground or a ship: a hand has to mean it, and presses twice. */
export const NO_RETURN: ReadonlySet<string> = new Set(['brake', 'touchdown', 'dock', 'touch']);
/** The group whose lever a craft climbs and burns by: to touch it then is to take the ship. */
const THRUST = 'power';
/** The switch for the direction an assist keeps to; at 0 it keeps the attitude there is. */
const WAY = 'mode';

/** By channel group: what a hand that has it does, and what the plan does with one it still has. */
const DOES: Readonly<Record<string, readonly [you: string, i: string]>> = {
  power: ['set the thrust', 'hold the thrust'],
  attitude: ['turn', 'turn'],
  slide: ['slide', 'slide'],
  rudder: ['steer', 'steer'],
  steer: ['steer', 'steer'],
  course: ['steer', 'steer'],
  drive: ['set the speed', 'hold the speed'],
  way: ['set the speed', 'hold the speed'],
  side: ['push sideways', 'push sideways'],
  brake: ['brake', 'brake'],
};
/** By channel: what to tell a hand that should push it that way, and the other. */
const PUSH: Readonly<Record<string, readonly [group: string, more: string, less: string]>> = {
  yaw: ['attitude', 'Steer right', 'Steer left'],
  pitch: ['attitude', 'Pull up', 'Push down'],
  steer: ['steer', 'Steer right', 'Steer left'],
  rudder: ['course', 'Steer right', 'Steer left'],
};

const YOURS = 'You have the ship. Auto takes it back from here.';
const NO_FURTHER = 'It gets no further from here.';
const AT_REST: Goal = { kind: 'hold', seconds: null };

const seconds = (ticks: number): number => ticks / TICKS_PER_SECOND;
const ticks = (s: number): number => s * TICKS_PER_SECOND;

export class Flyer {
  private plan: FlightPlan | null = null;
  private index = 0;
  /** Tick of its first plan. */
  private began: number | null = null;
  private flight: Flight | null = null;
  /** The leg flown last: its kind, and how long it lasted at the least. */
  private last: { kind: string; from: number } | null = null;
  /** How often a leg that may be tried only so often was begun. */
  private readonly tried = new Map<string, number>();
  /** Asked for and not here yet: for the next leg, or to see whether a hand still leads somewhere. */
  private asked: { check: boolean; stale: boolean } | null = null;
  /** What it flies is to give way to a new plan, though it flies on until that is here. */
  private due = false;
  private retry = 0;
  /** Since which tick nothing is flown. */
  private idle = 0;
  private vain = 0;
  /** Kinds of leg that have led nowhere once. */
  private readonly lost = new Set<string>();
  /** Set once it has given up: why. From then on it only flies to where the craft can be left. */
  private giving: string | null = null;
  private at: Errand | null = { to: null, docks: false, since: 0 };
  private end: End | null = null;
  private over = false;

  private tick = 0;
  private busy = true;
  private manned = true;
  /** The tick until which the craft is left alone, on a clock that nobody skips. */
  private rests: number | null = null;
  private sent: LegOutput = nothing();
  private timed = -Infinity;
  private settled = false;
  /** Set-points it found: whoever set them does not fly any more. */
  private found: readonly string[] = [];
  private stack: { stage: number; lock: number } | null = null;
  private presses: { action: string; tick: number }[] = [];
  /** Tick of the next look at what a hand does, while one has a group of the leg; whether a way leads on from there; when it is let go. */
  private shared: number | null = null;
  private reaches = true;
  private deadline: number | null = null;
  /** m/s in its tanks when the plan was taken. */
  private had: number | null = null;
  private note: string | null = null;
  private turnsTo: LegOutput['aims'] | null = null;

  constructor(
    private readonly legs: LegTable,
    readonly record: GoalRecord,
  ) {}

  /** What a plan is to lead to now: the task, or once that is given up a state the craft can be left in. */
  get goal(): Goal {
    if (this.giving !== null) return AT_REST;
    const { goal } = this.record.tasks[this.record.task]!;
    // (A stay counts from its first plan: a later one is for what is left of it.)
    if (goal.kind !== 'hold' || goal.seconds === null || this.began === null) return goal;
    return { ...goal, seconds: Math.max(0, goal.seconds - seconds(this.tick - this.began)) };
  }

  /** Whether a hand is to press twice now to take over (`confirm` of an engagement). */
  get confirm(): boolean {
    return this.flight !== null && NO_RETURN.has(this.flight.leg.kind);
  }

  /** Why it has given up, while it still brings the craft to where it can be left. */
  get stopping(): string | null {
    return this.giving;
  }

  /** What it does at another craft, for others that come there as well. Between two legs it is what the last one was for. */
  get errand(): Errand | null {
    return this.at;
  }

  /** Where the craft is to be turned to, by the last look; null: it may point where it does. */
  get aims(): LegOutput['aims'] | null {
    return this.turnsTo;
  }

  /** What is still to come of the plan it flies, for whoever compares the next one with it. */
  left(state: PlanState): { time: number; dv: number } | null {
    if (this.plan === null) return null;
    const { total, madeAt } = this.plan;
    return { time: Math.max(0, total.time - seconds(state.tick - madeAt)), dv: Math.max(0, total.dv - Math.max(0, (this.had ?? 0) - dvLeft(state))) };
  }

  /** The answer to the last wish for a plan. */
  take(answer: PlanAnswer): void {
    const { asked } = this;
    this.asked = null;
    if (this.end !== null || asked?.stale === true) return;
    const first = answer.ok ? answer.plan.legs[0] : undefined;
    if (answer.ok && first === undefined) {
      this.end = this.giving === null ? { kind: 'done' } : { kind: 'failed', why: this.giving };
      return;
    }
    if (asked?.check === true && this.flight !== null && !this.due) {
      // (The leg flies on: its law goes by what the craft does, and begun again each second it would forget what it has just pressed.)
      this.reaches = answer.ok;
      return;
    }
    if (!answer.ok || first === undefined) {
      this.retry = this.tick + ticks(RETRY);
      if (this.giving !== null) this.end = { kind: 'failed', why: this.giving };
      else if (++this.vain >= MOST_VAIN && !answer.ok) this.giveUp(answer.reason);
      return;
    }
    const { plan } = answer;
    this.began ??= plan.madeAt;
    const again = first.kind !== 'wait-for' && this.last?.kind === first.kind && plan.madeAt - this.last.from < ticks(SHORT);
    this.vain = again ? this.vain + 1 : 0;
    if (this.vain >= MOST_VAIN || plan.legs.some(({ kind }) => (this.tried.get(kind) ?? 0) >= (this.legs.get(kind)?.tries ?? Infinity))) {
      if (this.giving === null) this.giveUp(NO_FURTHER);
      else this.end = { kind: 'failed', why: this.giving };
      return;
    }
    this.plan = plan;
    this.had = null;
    this.index = 0;
    this.begin(first, plan.madeAt);
  }

  /** It is over for the goal: the craft is brought to where it can be left, and then the goal has failed for this reason. */
  giveUp(why: string): void {
    if (this.giving !== null || this.end !== null) return;
    this.giving = why;
    this.vain = 0;
    this.retry = this.tick;
    this.due = true;
    if (this.asked !== null) this.asked.stale = true;
  }

  /** What the books said to its last `ask`; null: they have entered it, and the goal goes on from there. */
  told(no: string | null): void {
    if (no !== null) this.giveUp(no);
    else this.due = true;
  }

  /** One look, one word. Thirty times a second while it is busy, now and then in a coast (`dueTick`). */
  step(view: FlyerView): FlyerWish[] {
    if (this.over) return [];
    this.tick = view.tick;
    this.manned = view.manned;
    const wishes: FlyerWish[] = [];
    const out = nothing();
    this.note = null;
    const pressed = this.pressedByHand(view);
    if (pressed === 'abort') this.end ??= { kind: 'held', why: YOURS };
    if (this.end === null && this.flight !== null) this.flyOn(view, this.flight, pressed !== null, out, wishes);
    // (Its engines are off between two legs; before the first one the craft is left as it was found.)
    if (this.flight === null) for (const id of Object.keys(this.sent.channels)) out.channels[id] = 0;
    else this.settle(view, out);
    if (this.end === null && (this.flight === null || this.due) && view.tick >= this.retry) this.want(false, wishes);
    this.turnsTo = out.aims ?? null;
    // What a hand takes over stands as the plan left it.
    if (this.end?.kind !== 'held') this.send(out, wishes);
    this.tell(view);
    if (this.end !== null) {
      this.over = true;
      wishes.push(this.end);
    }
    return wishes;
  }

  /** A craft is not as whoever flew it before left it: sticks the leg does not name are at rest, the assist is on, without which no hand is seen to let go, and keeps to no direction of theirs. */
  private settle({ profile: { def }, level, kept }: FlyerView, out: LegOutput): void {
    const { channels, actions, assist } = def;
    for (const c of channels) if (c.rest === 'spring' && c.by === undefined) out.channels[c.id] ??= 0;
    if (this.settled) return;
    this.settled = true;
    this.found = kept;
    const press = (button: ActionDef | undefined, value: number): void => {
      if (button !== undefined && !out.acts.some((a) => a.action === button.id)) out.acts.push({ action: button.id, arg: { kind: 'number', value } });
    };
    if (assist !== null && level === assist.levels[0]) press(actions.find((a) => a.does === 'assist'), assist.levels.indexOf(assist.default));
    press(actions.find((a) => a.params?.['channel'] === WAY), 0);
  }

  /** The tick it wants its next step at; null: something has to come from outside first. */
  dueTick(): number | null {
    if (this.over) return null;
    if (this.flight === null) return this.asked === null ? Math.max(this.retry, this.tick) : null;
    if (this.rests !== null && this.rests > this.tick && !this.manned) return this.rests;
    const soon = this.tick + 4;
    if (this.busy) return soon;
    const { until } = this.flight.leg.clock;
    return Math.min(this.tick + ticks(this.manned ? WATCHES : GLANCES), Math.max(soon, until ?? Infinity));
  }

  private begin(leg: Leg, tick: number): void {
    const model = this.legs.get(leg.kind);
    if (model === undefined) throw new Error(`no leg "${leg.kind}"`);
    this.flight = { leg, law: model.fly(leg), from: tick, past: new Map() };
    this.last = { kind: leg.kind, from: tick };
    this.tried.set(leg.kind, (this.tried.get(leg.kind) ?? 0) + 1);
    this.at = errandOf(leg, tick, this.at);
    this.shared = this.deadline = this.rests = null;
    this.reaches = true;
    this.busy = true;
    this.due = false;
  }

  private want(check: boolean, wishes: FlyerWish[]): void {
    if (this.asked !== null) {
      this.asked.check &&= check;
      return;
    }
    this.asked = { check, stale: false };
    wishes.push({ kind: 'plan' });
  }

  private flyOn(view: FlyerView, flight: Flight, pressed: boolean, out: LegOutput, wishes: FlyerWish[]): void {
    const { leg } = flight;
    this.had ??= dvLeft(view.state);
    if (pressed) {
      if (takenByThrust(leg)) {
        this.end = { kind: 'held', why: YOURS };
        return;
      }
      this.due = true;
    }
    const word = flight.law.step(view, out);
    this.note = out.say ?? null;
    this.share(view, leg, out, wishes);
    if (this.end !== null) return;
    this.watch(view, flight);
    // (A guard may have sent the craft another way.)
    if (this.flight !== flight) return;
    // (No clock is moved under a hand.)
    if (out.time !== null && this.shared === null) this.ask(out.time, view.tick, wishes);
    if (out.ask) wishes.push({ kind: 'ask', ask: out.ask });
    if (word === 'done') this.ended(view, leg);
    else if (word === 'again') this.due = true;
    else if (word !== 'going') this.leadsNowhere(view, leg, word.no);
  }

  /** What would be skipped on a clock of its own is waited for on everybody's: the craft has nothing to do until then. */
  private ask(time: TimeWish, tick: number, wishes: FlyerWish[]): void {
    let ask = time;
    const until = time.kind === 'park' ? (this.flight?.leg.clock.until ?? null) : null;
    if (until !== null) this.rests = until;
    else if (this.record.coast === 'live' && time.kind !== 'home') {
      if (time.kind !== 'jump') return;
      this.rests = time.tick;
      ask = { kind: 'park', untilUpMs: null };
    }
    // (Home again, the last one was asked for later than now.)
    if (Math.abs(tick - this.timed) < ticks(ASKS)) return;
    this.timed = tick;
    wishes.push({ kind: 'time', ask });
  }

  /** A leg ends by what the craft is, so the next one may begin; but only by numbers that still hold. */
  private ended(view: FlyerView, leg: Leg): void {
    this.flight = null;
    this.idle = this.retry = view.tick;
    const next = this.plan?.legs[this.index + 1];
    // (Whatever it waited for: it looks whether that is so before it goes on.)
    if (next === undefined || leg.primitive === 'powered' || leg.kind === 'wait-for' || leg !== this.plan!.legs[this.index] || view.tick - this.plan!.madeAt > ticks(FRESH) || !fits(next.entry, view)) return;
    this.index++;
    this.vain = 0;
    this.begin(next, view.tick);
  }

  private leadsNowhere(view: FlyerView, leg: Leg, why: string): void {
    this.flight = null;
    this.idle = this.retry = view.tick;
    if (this.lost.has(leg.kind)) this.giveUp(why);
    this.lost.add(leg.kind);
  }

  private watch(view: FlyerView, { leg, past }: Flight): void {
    for (const guard of leg.guards) {
      const x = view.value(guard.of);
      if (Number.isNaN(x)) {
        // (Nothing could ever break it. So nobody flies on by it, not even to where the craft can be left.)
        this.note = `Nobody here can watch "${guard.of}".`;
        if (this.giving !== null) this.end = { kind: 'failed', why: this.giving };
        else this.giveUp(this.note);
        return;
      }
      if (!broken(guard, x)) {
        past.delete(guard.id);
        continue;
      }
      const since = past.get(guard.id) ?? view.tick;
      past.set(guard.id, since);
      if (view.tick - since < ticks(guard.for)) continue;
      this.note = guard.say;
      if (guard.then === 'safe') this.giveUp(guard.say);
      else if (guard.then === 'abort' && leg.abort !== null) this.begin({ ...leg, kind: leg.abort, guards: [], abort: null, say: { now: guard.say, next: '' } }, view.tick);
      else this.due = true;
      return;
    }
  }

  /** What hands have taken of what the leg needs or moves: it flies with the rest as long as that leads somewhere. */
  private share(view: FlyerView, leg: Leg, out: LegOutput, wishes: FlyerWish[]): void {
    const { def, groups, groupOf } = view.profile;
    const driver = (group: string): string => view.drivers[groups.indexOf(group)] ?? 'plan';
    const uses = new Set(leg.needs);
    def.channels.forEach((c, i) => void (out.channels[c.id] !== undefined && uses.add(groups[groupOf[i]!]!)));
    const gone = [...uses].filter((g) => driver(g) !== 'plan');
    const rest = leg.needs.filter((g) => !gone.includes(g));
    if (gone.length === 0) {
      this.shared = this.deadline = null;
      this.reaches = true;
      if (view.warned) this.note = 'Press again to take over.';
      return;
    }
    if (gone.length === uses.size || (leg.needs.length > 0 && rest.length === 0) || (gone.includes(THRUST) && takenByThrust(leg))) {
      this.end = { kind: 'held', why: YOURS };
      return;
    }
    this.shared ??= view.tick;
    if (view.tick >= this.shared) {
      this.shared = view.tick + ticks(LOOKS);
      this.want(true, wishes);
    }
    // A stick that was let go of steers no more, and the plan has it back only from who took it.
    const steered = gone.every((g) => driver(g) === 'hand');
    if (steered && this.reaches) {
      this.deadline = null;
      const does = (groups: string[], who: 0 | 1): string => list([...new Set(groups.map((g) => DOES[g]?.[who] ?? 'fly'))]);
      this.note = `You ${does(gone, 0)}, I ${rest.length > 0 ? does(rest, 1) : 'do the rest'}.`;
      return;
    }
    this.deadline ??= view.tick + ticks(COUNTDOWN);
    const left = Math.ceil(seconds(this.deadline - view.tick));
    if (left <= 0) this.end = { kind: 'held', why: YOURS };
    else this.note = `${(steered && pushFor(gone, out)) || 'Press Auto'}, or I let go in ${left} s.`;
  }

  /**
   * What was pressed, and not from here. Either button locks the stack for a moment, and so does a tower that fires by itself, which is no
   * hand; only a stage counts its number up, by more than one where some have nothing left to do.
   */
  private pressedByHand(view: FlyerView): 'stage' | 'abort' | null {
    const now = { stage: view.value('stage'), lock: view.value('lock') };
    const was = this.stack ?? now;
    this.stack = now;
    this.presses = this.presses.filter(({ tick }) => view.tick - tick <= ticks(SHOWS));
    const mine = (action: string): boolean => {
      const i = this.presses.findIndex((p) => p.action === action);
      return i >= 0 && this.presses.splice(i, 1).length > 0;
    };
    if (now.stage > was.stage) return mine('stage') ? null : 'stage';
    return now.stage === was.stage && now.lock > was.lock && view.value('tower') !== 1 && !mine('abort') ? 'abort' : null;
  }

  /** Only what is new of what a leg wants. A lever it moved and does not name any more goes to rest, and what the assist was to keep is taken away. */
  private send(out: LegOutput, wishes: FlyerWish[]): void {
    const { sent } = this;
    const channels: Record<string, number> = Object.fromEntries(Object.keys(sent.channels).map((id) => [id, 0]));
    for (const [id, x] of Object.entries(out.channels)) channels[id] = Number.isFinite(x) ? Math.max(-1, Math.min(1, x)) : 0;
    const wanted = new Set(out.setPoints.map((p) => p.id));
    const stale = [...new Set([...this.found, ...sent.setPoints.map((p) => p.id)])].filter((id) => !wanted.has(id));
    this.found = [];
    const setPoints = [...stale.map((id): SetPoint => ({ kind: 'value', id, value: NaN })), ...out.setPoints.filter((p) => !sent.setPoints.some((was) => samePoint(was, p)))];
    const isNew = (id: string): boolean => {
      const was = sent.channels[id];
      return was === undefined || Math.abs(channels[id]! - was) > SAME || (was === 0) !== (channels[id] === 0);
    };
    const moved = Object.keys(channels).some(isNew);
    for (const { action } of out.acts) this.presses.push({ action, tick: this.tick });
    if (moved || out.acts.length > 0) this.rests = null;
    this.busy = moved || out.acts.length > 0 || this.shared !== null || this.flight?.leg.primitive === 'powered' || this.flight?.leg.primitive === 'path' || this.flight?.leg.primitive === 'contact';
    if (!moved && setPoints.length === 0 && out.acts.length === 0) return;
    this.sent = { channels: moved ? channels : sent.channels, setPoints: [...sent.setPoints, ...setPoints].filter((p, i, all) => wanted.has(p.id) && !all.some((later, j) => j > i && later.id === p.id)), acts: [], time: null };
    wishes.push({ kind: 'fly', out: { channels: { ...this.sent.channels }, setPoints, acts: out.acts, time: null } });
  }

  /** The line on the step card. */
  private tell({ tick }: FlyerView): void {
    const { record, flight } = this;
    if (flight === null) {
      // (Most plans are there at once: a line nobody can read is not shown.)
      if (this.end === null && record.leg !== null && tick - this.idle > ticks(1)) record.leg = lineOf(record.leg, { ...record.leg, say: this.giving ?? 'Looking for the way on.', endsAt: null });
      return;
    }
    const { leg, from } = flight;
    const { until } = leg.clock;
    const endsAt = until !== null && until > tick ? until : until === null ? from + Math.round(ticks(leg.need.time)) : null;
    record.leg = lineOf(record.leg, { kind: leg.kind, say: this.note ?? leg.say.now, endsAt });
  }
}

/** A hand at the lever or the stage button of a climb or a burn has the whole ship: nothing of it can be flown without them. */
const takenByThrust = (leg: Leg): boolean => leg.primitive === 'powered' && !NO_RETURN.has(leg.kind);

const nothing = (): LegOutput => ({ channels: {}, setPoints: [], acts: [], time: null });

/** (Begun again and again at the same craft, it is at that since the first time.) */
function errandOf({ at }: Leg, tick: number, was: Errand | null): Errand | null {
  const to = at?.kind === 'port' ? at.key.craft : at?.kind === 'craft' ? at.craft : null;
  return typeof to === 'string' ? { to, docks: at!.kind === 'port', since: was?.to === to ? was.since : tick } : null;
}

type Line = NonNullable<GoalRecord['leg']>;
/** The same line is the same object: whoever sends records looks no further. */
const lineOf = (was: Line | null, now: Line): Line => (was !== null && was.kind === now.kind && was.say === now.say && was.endsAt === now.endsAt ? was : now);

const broken = ({ over, under }: Guard, x: number): boolean => (over !== undefined && x > over) || (under !== undefined && x < under);

const within = (x: number, [low, high]: readonly [number, number]): boolean => {
  const room = ROOM * Math.max(...[low, high].map((n) => (Number.isFinite(n) ? Math.abs(n) : 0)));
  return !(x < low - room || x > high + room);
};

/** Whether a leg can begin from here. Bounds in quantities nobody measures here are left to its own law. */
function fits(e: Envelope, view: PlanView): boolean {
  const { state: s } = view;
  if (e.frame.kind !== 'part' && e.frame.body !== s.body) return false;
  if (e.landed !== undefined && e.landed !== s.landed) return false;
  if (e.engines === 'off' && s.stages[0]?.lit === true) return false;
  if (e.rate !== undefined && !within(v3.len(s.w), [0, e.rate])) return false;
  for (const of of ['distance', 'closing', 'speed', 'climb', 'height', 'pressure'] as const) {
    const bounds = e[of];
    if (bounds !== undefined && !within(view.value(of), bounds)) return false;
  }
  for (const of of ['offAxis', 'angle'] as const) {
    const most = e[of];
    if (most !== undefined && !within(view.value(of), [0, most])) return false;
  }
  return true;
}

function samePoint(a: StationState['setPoints'][number], b: StationState['setPoints'][number]): boolean {
  if (a.id !== b.id) return false;
  if (a.kind === 'value' && b.kind === 'value') return Math.abs(a.value - b.value) <= (Math.abs(b.value) < Math.PI ? SAME_WAY : SAME_POINT);
  if (a.kind === 'dir' && b.kind === 'dir') return v3.angle(v3.fromTuple(a.dir), v3.fromTuple(b.dir)) <= SAME_WAY;
  return a.kind === 'path' && b.kind === 'path' && JSON.stringify(a) === JSON.stringify(b);
}

/** What to tell the hands that have these groups, from what the leg would do with them; null when they are to do nothing. */
function pushFor(groups: readonly string[], { channels }: LegOutput): string | null {
  let [most, words]: [number, string | null] = [0.05, null];
  for (const [id, [group, more, less]] of Object.entries(PUSH)) {
    const x = channels[id] ?? 0;
    if (groups.includes(group) && Math.abs(x) > most) [most, words] = [Math.abs(x), x > 0 ? more : less];
  }
  return words;
}

/** What a new plan costs beside what was left of the last one; null when that is not worth a word. */
export function difference(was: { time: number; dv: number }, { total }: FlightPlan): string | null {
  const more = (x: number, words: string): string => `${words} ${x > 0 ? 'more' : 'less'}`;
  const [time, dv] = [total.time - was.time, total.dv - was.dv];
  const words = [...(Math.abs(time) >= 60 ? [more(time, span(Math.abs(time)))] : []), ...(Math.abs(dv) >= 10 ? [more(dv, speed(Math.abs(dv)))] : [])];
  return words.length > 0 ? `New plan: ${words.join(', ')}.` : null;
}

// ------------------------------------------------------------------------------------------------ what it sees

/** The state of a craft of an island, about its body also where the island counts from a point that orbits with it. */
export function stateOf(vessel: Vessel, env: VesselEnvironment, tick: number, craft: number = vessel.helm.craft): PlanState {
  const { origin } = env;
  return planStateOf(origin ? { ...vessel, r: v3.add(vessel.r, origin.r), v: v3.add(vessel.v, origin.v) } : vessel, env, tick, craft);
}

export interface Seen {
  vessel: Vessel;
  state: PlanState;
  caps: Capabilities;
  body: BodyInfo;
  station: Pick<StationState, 'drivers' | 'level' | 'setPoints'> & Partial<Pick<StationState, 'controls'>> & { warned: number };
  profile: Profile;
  /** Seconds its clock is ahead of everybody's. */
  ahead: number;
  /** Which of several craft joined together. */
  craft?: number;
  /** Any craft as it is at the tick of `state`. */
  others(id: CraftId): SeenCraft | null;
  /** What may be within so many metres of it (`PlanView.about`). */
  about?(reach: number): Iterable<SeenThing>;
}

const HANDS = 'hands:';
const SWITCH = 'switch:';

/**
 * What a flyer sees of a craft, the same from a server, a practice session and a page. Quantities by name beside those a guard may have:
 * 'fine' (1: only a part of the stick is given), 'stage' (number of the stage the next press fires), 'lock' (s for which its stack takes
 * no press), 'tower' (1: an escape tower that fires by itself is on it), 'height' (m over the reference radius), 'speed' (m/s about the
 * body), 'ahead', and 'hands:' with a group of channels (1: the plan does not have it, 0: it does), 'switch:' with a channel (1: it is
 * thrown; NaN: it has none), 'bar' (of a launch bar: 0 up, 1 on a catapult, 2 shot off by it); any other is NaN.
 */
export function seen({ vessel, state, caps, body, station, profile, ahead, others, about, craft = vessel.helm.craft }: Seen): FlyerView {
  const value = (name: string): number => {
    if (name.startsWith(HANDS)) {
      const g = profile.groups.indexOf(name.slice(HANDS.length));
      return g < 0 ? NaN : Number(station.drivers[g] !== 'plan');
    }
    if (name.startsWith(SWITCH)) {
      if (name === `${SWITCH}gear` && !gearMoves(vessel, craft)) return NaN;
      const at = station.controls?.values[profile.def.channels.findIndex((c) => c.id === name.slice(SWITCH.length))];
      return at === undefined ? NaN : Number(at !== 0);
    }
    switch (name) {
      case 'bar':
        return barOf(vessel, craft);
      case 'fine':
        return Number(vessel.fineControl);
      case 'stage':
        return vessel.crafts[craft]?.nextStage ?? NaN;
      case 'lock':
        return vessel.crafts[craft]?.stageLockout ?? NaN;
      case 'tower':
        return Number(firesByItself(vessel, craft));
      case 'thrust':
        return thrustShare(vessel, state);
      case 'periapsis':
        return apsidesOf(state, body).pe;
      case 'height':
        return v3.len(state.r) - body.radius;
      case 'speed':
        return v3.len(state.v);
      case 'ahead':
        return ahead;
      default:
        return NaN;
    }
  };
  const manned = vessel.parts.some((p) => p.craft === craft && p.stations?.some((s) => s.manned) === true);
  return { tick: state.tick, state, caps, drivers: station.drivers, profile, level: station.level, kept: station.setPoints.map((p) => p.id), manned, warned: station.warned > 0, value, craft: others, ...(about && { about }) };
}

/** What the launch bar of a craft does, in the order of its words; NaN: it has none. */
function barOf(vessel: Vessel, craft: number): number {
  const bar = vessel.parts.flatMap((p) => (p.craft === craft ? p.modules : [])).find((m) => m.type === 'launchBar');
  return bar === undefined ? NaN : BAR.indexOf(bar.phase);
}
const BAR: readonly string[] = ['off', 'on', 'stroke'];

/** (In air an engine gives a little less than its number: what guards this looks for less than half.) */
function thrustShare(vessel: Vessel, { stages: [engine] }: PlanState): number {
  const lever = vessel.throttle;
  if (!(lever > 0)) return 1;
  if (!engine?.lit) return 0;
  return engine.thrust > 0 ? vessel.thrust / (engine.thrust * (engine.minThrottle + (1 - engine.minThrottle) * lever)) : 0;
}

/** What hands at a station do for a step of a plan. */
export interface Hands {
  /** A sample of its channels; null: they stand as they are asked to already. */
  values: number[] | null;
  /** A lever the step names is off its rest by it. */
  opens: boolean;
  /** Its buttons, in order: the number of the action, and whether it moves something of the craft. */
  presses: { action: number; arg: ActionArg; moves: boolean }[];
}

/** By kind of set-point, what does the button that puts one there; a way is taken back like it was given, and a number too. */
const PUTS: Readonly<Partial<Record<SetPoint['kind'], string>>> = { value: 'setPoint', path: 'setPath' };

/** The button of a profile for a set-point. (The hard stop of a rocket engine has none: its leg closes the lever.) */
function buttonFor({ actions }: Profile['def'], p: SetPoint): { action: string; arg: ActionArg } | null {
  const gone = p.kind === 'value' && Number.isNaN(p.value);
  const button = actions.find((a) => a.params?.['set'] === p.id && (gone ? a.does === 'setPoint' || a.optional === true : a.does === PUTS[p.kind]));
  if (button === undefined || p.kind === 'dir') return null;
  if (p.kind === 'value') return { action: button.id, arg: button.does === 'setPoint' ? { kind: 'number', value: p.value } : { kind: 'none' } };
  return { action: button.id, arg: { kind: 'path', frame: p.frame, points: p.points, speeds: p.speeds } };
}

/** A step of a plan in the words of a station: the same from a server and in practice. */
export function handsFor({ channels, setPoints, acts }: LegOutput, vessel: Vessel, own: CraftId, station: Pick<StationState, 'controls' | 'drivers'>, { def, groupOf }: Profile): Hands {
  const asked = station.controls.values;
  const values = def.channels.map((c, i) => {
    const x = channels[c.id];
    return x === undefined || c.by !== undefined || c.range === 'dir' || station.drivers[groupOf[i]!] !== 'plan' ? asked[i]! : stepsOf(c, x);
  });
  const presses = [...setPoints.flatMap((p) => buttonFor(def, p) ?? []), ...acts].flatMap(({ action: id, arg }) => {
    const action = def.actions.findIndex((a) => a.id === id);
    if (action < 0) return [];
    const { does, authority } = def.actions[action]!;
    const key = does === 'undock' && arg.kind === 'part' ? linkedPort(vessel, own, arg.key) : undefined;
    return key === null ? [] : [{ action, arg: key === undefined ? arg : { kind: 'part' as const, key }, moves: authority === 'craft' }];
  });
  return { values: values.some((x, i) => x !== asked[i]) ? values : null, opens: def.channels.some((c, i) => channels[c.id] !== undefined && values[i] !== 0), presses };
}

/** The port `key` names, of craft `own`; where it names none, the one that joins the two, of the craft or else of its load. Null: nothing is docked there. */
export function linkedPort(vessel: Vessel, own: CraftId, key: PartKey): PartKey | null {
  if (key.part !== '') {
    const named = findPart(vessel, key);
    return vessel.links.some(({ a, b }) => a === named || b === named) ? key : null;
  }
  const other = key.craft === own ? null : key.craft;
  const ends = vessel.links.filter((l) => l.join !== 'latch').flatMap(({ a, b }) => [[nameOfPart(vessel, a), nameOfPart(vessel, b)] as const, [nameOfPart(vessel, b), nameOfPart(vessel, a)] as const]);
  for (const of of [own, ...jointsOf(vessel, vessel.crafts.findIndex((c) => c.craftId === own)).loads]) {
    const joint = ends.find(([mine, theirs]) => mine.craft === of && theirs.craft !== of && (other === null || theirs.craft === other));
    if (joint) return joint[0];
  }
  return null;
}
