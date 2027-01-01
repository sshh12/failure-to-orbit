/**
 * THE HOUSE OF GOALS. Whoever gives a goal may close the page: it is launched, waits for its turn, its window or another goal, flies and
 * ends here, once a pass, and is written with the ship it flies. One goal that breaks ends alone.
 *
 * A goal acts as a pilot of its own (`src/universe/principal.ts`) and sits at the helm of its craft only while it flies: whatever stands,
 * waits its coast out on everybody's clock or is in its owner's hands has no pilot here and costs a pass nothing.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { WARP_LEVELS } from '@/core/contracts/defs';
import type { AccountId, CraftId, GoalId } from '@/core/contracts/ids';
import type { CraftRef, Errand, Goal, GoalRecord, PlanAnswer, SeenThing, Task, TimeWish } from '@/core/contracts/plan';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { Booking, EnterRequest } from '@/core/contracts/things';
import type { DocumentFormat } from '@/core/contracts/versions';
import type { GoalMessage, ServerMessage } from '@/core/contracts/wire';
import type { StoredUniverse } from '@/core/contracts/universe';
import { difference } from '@/plan/flyer';
import { plan as planned } from '@/plan/plan';
import { craftsOf, isCraftId, settleEntered, settleTask, type Crafts } from '@/plan/refs';
import { GIVEN_UP } from '@/plan/say';
import { carry, type CraftAt, seenAs, thingAt, type WorldDeps, worldOf } from '@/plan/universe';
import { utOfTick } from '@/sim/clock';
import { controlProfiles, type Profile } from '@/sim/control/stations';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { standsAt } from '@/sim/support/hold';
import { structureOf, type Vessel } from '@/sim/vessel';
import type { StationRuntime } from '@/sim/vessel/types';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { findCraft, may, thingOf } from '@/universe/access';
import { readDocument, writeDocument } from '@/universe/documents';
import type { HostedIsland, UniverseHost } from '@/universe/host';
import { islandInput, stamp } from '@/universe/islands';
import { loadsOf } from '@/universe/launch';
import { hasControls } from '@/universe/kinds';
import { padsOf } from '@/universe/pads';
import { openGoal as actFor, sessionOf } from '@/universe/principal';
import type { ClockRec, Effect, PilotRec, VesselRec } from '@/universe/records';
import { hasHands } from '@/universe/sessions';
import type { Settlements } from '@/universe/settlements';
import { timerKind } from '@/universe/timers';
import type { Universe } from '@/universe/universe';
import { askLook, askPlan, BROKEN, type Bookings, type CraftLook, type GoalFlight, type GroundLedger, NEWER, noWay, openGoal, type PilotDeps, type Planner, secondsOf, ticksOf } from './agents';
import { Beat, type Out, type ShardSession } from './out/out';

type Ask = GoalMessage['ask'];
type SetAsk = Extract<Ask, { kind: 'set' }>;
type Launch = Extract<EnterRequest, { kind: 'craft' }>;

/** Goals of one owner that are at something, and those that wait behind them. */
const UNDER_WAY = 5;
const WAITING = 15;
/** Goals that fly at once, whatever a pass has room for. */
const MOST_FLYING = 24;
/** What a pass may take, ms, before no further goal begins to fly; and over how long that is looked at, ms of up-time. */
const PASS_MS = 12;
const PASSES_OVER_MS = 10_000;
/** What a flying goal takes of a pass until one has been seen, ms. */
const FIRST_COST_MS = 0.3;
/** Faults in a row that end a goal, how long it is left alone after one, and how long it has to fly well for the count to begin anew, ms. */
const MOST_FAULTS = 5;
const AFTER_FAULT_MS = 2000;
const WELL_MS = 30_000;
/** A goal that is kept out of its seat for longer than this, ms, holds nobody awake any more. */
const KEPT_OUT_MS = 300_000;
/** One that has done nothing for so long and does not say why is a fault, ms. */
const MUTE_MS = 3_600_000;
/** How long the ground a craft is to be put on may take, ms. */
const GROUND_MS = 90_000;
/** What was refused is tried again after this, ms; a home-coming that somebody walks in the way of sooner. */
const AGAIN_MS = 30_000;
const PEOPLE_MS = 3000;
const SEAT_MS = 3000;
const WISHES_MS = 2000;
/** Whoever is aboard has this long to answer whether time may be skipped, ms. */
const ANSWER_MS = 60_000;
/** After it has dropped a stage a craft skips no time for this long, s: what it dropped is still beside it. */
const PARTED_S = 20;
/** Two waits for ticks this near to each other, s, are one. */
const SAME_WAIT_S = 30;
/** A coast on everybody's clock that lasts longer than this, s, is waited out on rails; and it is back at the controls so long before its end. */
const PARK_S = 180;
const BACK_S = 60;
/** It asks for its pad so long before it is to lift off, s: the ground there is made ready first. */
const PAD_S = 120;
/** With somebody aboard an input is stamped so many ticks ahead: their page has it before it is flown. */
const STAMPED_AHEAD = 8;
/** An owner away from the controls this long, ms, leaves the ship to its goal again. */
const AWAY_MS = 60_000;
/** Up-time a goal has by itself, and one that waits on everybody's clock, ms; what it gets on top to put the craft where it can be left; and how long one that is over stays in the list. */
const DAY_MS = 86_400_000;
const LIVE_MS = 30 * DAY_MS;
const STOPPING_MS = 600_000;
const KEPT_MS = 7 * DAY_MS;
/** Of one owner's goals that are over so many stay in the list, twice as many while others name them; and how often the list is cleared of old ones, ms. */
const LISTED = 20;
const CLEARED_EVERY_MS = 60_000;
/** Answers kept for whoever has not heard them yet. */
const NEWS = 8;
const SAVED_EVERY_MS = 1000;
const MOST_TASKS = 64;
const ID_MAX = 200;

const { yours: YOURS, over: OVER, calledOff: CALLED_OFF } = GIVEN_UP;
const LOST = 'The ship is lost.';
const TOO_LONG = 'It took far longer than planned.';
const NO_GOAL = 'There is no such goal.';
const NO_CRAFT = 'There is no such ship.';
const NOT_YOURS = 'That ship is not yours to send.';
const NO_CONTROLS = 'Nobody can fly it: it has no controls.';
const HAS_HANDS = 'Somebody else is at its controls.';
const NOT_BEGUN = 'It has not begun yet: call it off instead.';
const HAS_GOAL = 'Another goal has that ship.';
const NO_GROUND = 'The ground there could not be loaded in time.';
const TURN = 'Waits for its turn.';
const UPDATE = 'The server is about to be updated: it goes on after that.';
const GOES_ON = 'It goes on by itself.';

const isText = (x: unknown): x is string => typeof x === 'string';
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

export const GOAL_DOCUMENT: DocumentFormat<GoalRecord> = {
  kind: 'goal',
  format: 1,
  upgrade: {},
  check(doc): doc is GoalRecord {
    if (!isRecord(doc) || !isText(doc['id']) || !isText(doc['owner']) || !(doc['craft'] === null || isText(doc['craft']))) return false;
    const { tasks, task, after, state, coast } = doc;
    if (!Array.isArray(tasks) || typeof task !== 'number' || tasks[task] === undefined || !tasks.every((t) => isRecord(t) && isRecord(t['goal']) && isText(t['goal']['kind']))) return false;
    if (!Array.isArray(after) || !after.every(isText) || !isRecord(doc['learned'])) return false;
    if (!['waiting', 'flying', 'held', 'done', 'failed'].includes(state as string) || !(coast === 'soon' || coast === 'live')) return false;
    return ['at', 'failures', 'endsUpMs', 'version'].every((k) => typeof doc[k] === 'number');
  },
};

/** Something has to be done for a goal: the pass of that instant looks at it. A sleeping server gets up for it. */
const GOAL_DUE = timerKind('goalDue', () => undefined, true);

export interface HouseDeps {
  defs: DefLibrary;
  terrain: TerrainProvider;
  u: Universe;
  host: UniverseHost;
  /** A monotonic clock, ms. */
  now: () => number;
  log: (event: string, fields?: Record<string, unknown>) => void;
  /** Whether the ground of a site is in; where it is not, it is asked for. */
  siteReady(site: string): boolean;
  /** Whether a craft that stands on a pad as a row can be built there now; where not, it is made ready. */
  padReady(pad: string, vehicle: string): boolean;
  /** Asks for a pad; a sentence when there will be none. */
  launch(who: GoalId, request: Launch): string | null;
  /** It stands on its pad, or is to wait for none any more. */
  launchOver(who: GoalId): void;
  /** What puts the craft of a launch on its pad to be looked at; a sentence when it would not stand there. */
  stand(request: Launch): (() => CraftLook) | string;
  /** Somebody looks at what is at this clock's time. */
  viewed(clockId: string): boolean;
  /** The server is about to be replaced: no goal sets a ship going that stands. What is in the air or on a coast is flown as ever. */
  leaving?(): boolean;
  /** The towns and stations: where their places are, and what is entered there for a goal. */
  towns: Pick<Settlements, 'now' | 'ask' | 'documents'>;
  plan?: Planner;
  bookings?: Bookings;
  ground?: GroundLedger;
}

/** What the operator is told of the goals. */
export interface GoalFigures {
  flying: number;
  waiting: number;
  held: number;
  /** Goals that broke, since the shard began. */
  faults: number;
  /** The goals' share of the last pass, ms. */
  passMs: number;
  /** How many may fly at once now. */
  most: number;
  /** The longest that one has waited for its turn, ms; and how many have done nothing for an hour and do not say why. */
  longestTurnMs: number;
  mute: number;
}

/** A command: the page it is of, by its session's token, and its number there. (Every page counts from 1.) */
export interface Command {
  page: string;
  id: number;
}
const same = (a: Command | null | undefined, b: Command): boolean => a?.id === b.id && a.page === b.page;

/** A plan that was asked for before anything is changed. */
interface Asked {
  /** Whose command it is; null: it has come to it by itself. */
  by: Command | null;
  /** What it is to do instead of what it does. */
  instead: { tasks: Task[]; coast: GoalRecord['coast'] } | null;
  /** It has just been given: without a plan there is no such goal. */
  fresh?: boolean;
  /** What was asked of it just before and has no answer yet: when there is no way to this, it is that one's turn again. */
  before?: Asked | null;
}

/** What a goal was at when it took up what a command asked for. */
interface Was {
  by: Command;
  /** There was no such goal. */
  fresh: boolean;
  record: Pick<GoalRecord, 'craft' | 'tasks' | 'task' | 'after' | 'coast' | 'at' | 'endsUpMs' | 'state' | 'heldBy' | 'reason'>;
  over: Run['over'];
  left: Run['left'];
  way: Run['way'];
}

/** The craft and the tasks a goal goes on with; what it waits for; or why it cannot. */
type Settled = { tasks: Task[]; craft: CraftId } | { waits: string } | { no: string };

interface Run {
  readonly record: GoalRecord;
  /** Null: nothing flies it. */
  flight: GoalFlight | null;
  /** The plan it is to begin with, and the tick it was made at. */
  first: PlanAnswer | null;
  asked: Asked | null;
  /** Counts what was asked of it: an answer to an older wish comes too late. */
  turn: number;
  /** How it has come to its end while something else was asked of it: that is what counts if there is no way to the other. */
  over: { state: 'done' | 'failed'; reason: string | null } | null;
  /** For a command that is taken back when its way has been found; null: nobody can take it back any more. */
  was: Was | null;
  /** The newest way it is flown by, and with which version of its owner it came. */
  way: { version: number; answer: PlanAnswer & { ok: true } } | null;
  /** Clock tick of its next step; null: it waits for a plan. And the clock whose ticks its are. */
  dueTick: number | null;
  clock: string | null;
  manned: boolean;
  /** Its station has been given to it, or is to be. */
  engaged: 'no' | 'due' | 'yes';
  /** The pad it has asked for. */
  launch: boolean;
  /** It has nothing to wait for on its pad. */
  timely: boolean;
  refused: string | null;
  /** What it waits for is not there, and nothing here is under way to it: nobody stays awake for that. */
  lacks: boolean;
  /** Up-time since when it is kept out of its seat, since when it has waited for its turn, and since when it has not flown and given no reason. */
  keptOut: number | null;
  turnSince: number | null;
  muteSince: number | null;
  /** What was last written in the log of it. */
  noted: string;
  loads: Map<string, CraftId>;
  /** Up-time before which it is left alone. */
  again: number;
  groundSince: number | null;
  faults: number;
  faultUp: number;
  /** Up-time before which it asks nothing of the clock, the tick before which it skips none, and the last wait it asked for. */
  wishes: number;
  partedUntil: number;
  parts: number;
  wait: { tick: number; stopped: boolean; asked: number | null } | null;
  /** What was still to come when it was let go of. */
  left: { time: number; dv: number } | null;
  /** What has changed in the plan since then, for the first line it flies with. */
  change: string | null;
  savedUp: number;
  dirty: boolean;
}

interface Owner {
  version: number;
  /** Of what changes all the time, the line of the step card. */
  line: number;
  /** The last answers to commands, with which version each came, and whether its page has been sent it. */
  news: { version: number; to: Command; goal: GoalId | null; answer: PlanAnswer; sent: boolean }[];
}

const byId = (a: Run, b: Run): number => (a.record.id < b.record.id ? -1 : 1);
/** What it is at, as far as the log goes. */
const doing = ({ state, task, leg, reason }: GoalRecord): string => [state, task, leg?.kind, reason].join('|');
const isOver = ({ record: { state } }: Run): boolean => state === 'done' || state === 'failed';
/** What it waits for with its ship, for how long nobody knows; null: it does not. */
const waitsFor = ({ craft, leg, tasks, task }: GoalRecord): string | null => (craft !== null && leg?.kind === 'wait-for' && tasks[task]!.goal.kind !== 'hold' ? `${leg.say}.` : null);
/** It waits for its time on everybody's clock. */
const isParked = ({ record: { state, dueUpMs } }: Run): boolean => state === 'waiting' && dueUpMs !== null;
const launchOf = ({ record: { enter } }: Run): Launch | null => (enter?.kind === 'craft' ? enter : null);
const idOf = ({ craft }: Task): CraftId | null => (typeof craft === 'string' && isCraftId(craft) ? craft : null);
/** The craft of the task it is at; null: it is only described yet. */
const shipOf = ({ record: { tasks, task } }: Run): CraftId | null => idOf(tasks[task]!);
/** The other goals a goal names: those it waits for, and those whose craft it speaks of. */
const goalOf = (ref: CraftRef): GoalId | null => (typeof ref === 'string' ? (ref.startsWith('@') ? ref.slice(1) : null) : 'load' in ref ? (ref.of ?? null) : null);
const goalsIn = ({ after, tasks }: GoalRecord): GoalId[] => [...after, ...tasks.flatMap((t) => craftsOf(t).flatMap((ref) => goalOf(ref) ?? []))];
const finite = (x: unknown): boolean => (typeof x === 'number' ? Number.isFinite(x) : Array.isArray(x) ? x.every(finite) : isRecord(x) ? Object.values(x).every(finite) : true);

/** A craft of the vessel that is looked at, where it stands there. */
const lookedAt = ({ vessel, env, tick }: CraftLook, id: CraftId): CraftAt | null => (vessel.crafts.some((c) => c.craftId === id) ? indexed({ vessel, body: env.bodyId, r: vessel.r, v: vessel.v, q: vessel.q, tick }, id) : null);

/** The planner of a shard that has no thread for it. */
export const atOnce: Planner = (from) => {
  const made = from();
  return Array.isArray(made) ? planned(...made) : made;
};

const NO_BOOKINGS: Bookings = { free: () => true, book: () => null, release: () => undefined };
const NO_LEDGER: GroundLedger = { reserve: () => true, release: () => undefined };

export class AgentHost implements Out {
  private readonly runs = new Map<GoalId, Run>();
  /** Those of them that are not over. */
  private readonly going = new Set<Run>();
  private readonly owners = new Map<AccountId, Owner>();
  private readonly told = new WeakMap<ShardSession, { version: number; line: number }>();
  private readonly beat = new Beat(() => 1000);
  private readonly pilot: PilotDeps;
  private up = 0;
  private faults = 0;
  private lastMs = 0;
  /** A flying goal's share of a pass, ms: a running mean. */
  private cost = FIRST_COST_MS;
  private passes: { up: number; ms: number }[] = [];
  private p95 = 0;
  /** Up-times at which goals began to fly: what they cost is not in the passes yet. */
  private begun: number[] = [];
  /** Goals that have a turn, all of them and by owner: counted once a pass. */
  private busy = { all: 0, of: new Map<AccountId, number>() };
  private clearedUp = 0;

  constructor(private readonly deps: HouseDeps) {
    const { u, host, defs, terrain, towns } = deps;
    const bookings = deps.bookings ?? NO_BOOKINGS;
    const { system } = u;
    const world: Omit<WorldDeps, 'craftAt' | 'free'> = {
      defs, terrain, system, liveTick: () => u.liveTick(), about: (...at) => this.about(...at), errand: (id) => this.errand(id), town: (id) => towns.now(id)?.doc ?? null, towns: () => towns.documents(),
      upMs: () => u.up, roster: u.roster, empty: (...at) => this.empty(...at),
    };
    this.pilot = {
      defs, system, world: (by, look) => worldOf({ ...world, craftAt: (id, tick) => this.craftAt(id, tick) ?? lookedAt(look, id), free: (at, span) => bookings.free(at, this.booked(at, span, look.tick), by) }), plan: deps.plan ?? atOnce, bookings, booked: (...need) => this.booked(...need), ground: deps.ground ?? NO_LEDGER,
      enter: (by, { settlement, op }) => {
        const answer = towns.ask(by, settlement, op);
        return answer.ok ? null : answer.reason;
      },
      craft: (id, tick) => {
        const at = this.craftAt(id, tick);
        return at && seenAs(carry(system, at, tick));
      },
      about: (...at) => this.around(...at),
    };
    host.taps.push({ effect: (e: Effect) => this.heard(e) });
  }

  // ---------------------------------------------------------------------------------------------- the store

  /** The goals of before a restart. Each goes on from where its craft is now. */
  restore(stored: StoredUniverse): void {
    const { u, log } = this.deps;
    for (const [key, text] of stored.rows.get('goal') ?? []) {
      if (text === null) continue;
      const read = readDocument(GOAL_DOCUMENT, String(text));
      // (One that this build cannot read stays in the store as it is.)
      if (!read.ok) log('document-unread', { table: 'goal', key, error: read.error });
      else if (u.accounts.has(read.doc.owner)) this.add({ ...newRun(read.doc), noted: doing(read.doc) });
    }
    for (const p of [...u.pilots.values()]) {
      if (p.kind !== 'goal') continue;
      const run = this.runs.get(p.principal);
      if (run === undefined || isOver(run)) u.closeGoal(p.principal);
      else if (run.record.state === 'flying' && p.vesselId !== null) this.fly(run, null, 'yes');
    }
    for (const run of this.going) {
      if (run.record.reason === UPDATE) run.record.reason = null;
      if (run.record.state === 'flying' && run.flight === null) run.record.state = 'waiting';
      this.arm(run);
      this.touch(run);
    }
    for (const { record } of this.runs.values()) this.ownerOf(record.owner).version++;
  }

  private add(run: Run): void {
    this.runs.set(run.record.id, run);
    if (!isOver(run)) this.going.add(run);
  }

  /** Nothing of it is left, in the list or in the store. */
  private drop(run: Run): void {
    const { id, owner } = run.record;
    this.runs.delete(id);
    this.going.delete(run);
    this.pilot.bookings.release(id);
    this.pilot.ground.release(id);
    this.deps.u.disarm(`goal:${id}`);
    this.deps.u.write({ kind: 'row', table: 'goal', key: id, row: null });
    this.ownerOf(owner).version++;
  }

  /** Of what is over an owner keeps the last few. What another goal still names goes last: that one says what it waits for. */
  private trim(owner: AccountId): void {
    const all = this.of(owner);
    const named = new Set(all.filter((r) => !isOver(r)).flatMap((r) => goalsIn(r.record)));
    const over = all.filter(isOver).sort((a, b) => a.record.endsUpMs - b.record.endsUpMs);
    let n = over.length;
    for (const run of over) if (n > LISTED && !named.has(run.record.id)) this.drop(run), n--;
    for (const run of over) if (n > 2 * LISTED && this.runs.has(run.record.id)) this.drop(run), n--;
  }

  private save(run: Run): void {
    const { record, flight } = run;
    run.dirty = false;
    run.savedUp = this.up;
    // (Of a stay only what is left of it is still to come.)
    const tasks = flight === null ? record.tasks : record.tasks.map((task, i) => (i === record.task ? { ...task, goal: flight.goal } : task));
    this.deps.u.write({ kind: 'row', table: 'goal', key: record.id, row: writeDocument(GOAL_DOCUMENT, { ...record, tasks }) });
  }

  private arm({ record }: Run): void {
    const key = `goal:${record.id}`;
    if (record.state === 'waiting' && record.dueUpMs !== null) this.deps.u.arm(key, record.dueUpMs, GOAL_DUE);
    else this.deps.u.disarm(key);
  }

  /** The record says something new: it is written with this pass, and its owner told. */
  private touch(run: Run): void {
    run.record.version++;
    run.dirty = true;
    run.savedUp = -Infinity;
    this.ownerOf(run.record.owner).version++;
    this.note(run);
  }

  /** Each thing it comes to be at is a line for whoever asks later why it did not arrive. (That it is over has a line of its own.) */
  private note(run: Run): void {
    const { id, owner, craft, task, leg, state, reason } = run.record;
    const now = doing(run.record);
    if (now === run.noted || isOver(run)) return;
    run.noted = now;
    this.deps.log('goal', { goal: id, owner, craft, task, leg: leg?.kind ?? null, state, reason });
  }

  private ownerOf(id: AccountId): Owner {
    let o = this.owners.get(id);
    if (o === undefined) this.owners.set(id, (o = { version: 0, line: 0, news: [] }));
    return o;
  }

  /** What came of a way that was looked for, for whoever has asked; `run`: the goal it is for, which goes by it if there is one. */
  private say(owner: AccountId, to: Command | null, answer: PlanAnswer, run: Run | null = null): void {
    const o = this.ownerOf(owner);
    const version = ++o.version;
    if (run !== null && answer.ok) run.way = { version, answer };
    if (to !== null) o.news = [...o.news.slice(1 - NEWS), { version, to, goal: run?.record.id ?? null, answer, sent: false }];
  }

  // ---------------------------------------------------------------------------------------------- what an owner is told

  due(s: ShardSession, nowMs: number): boolean {
    const owner = s.watches === undefined ? this.owners.get(s.accountId) : undefined;
    if (owner === undefined) return false;
    const told = this.told.get(s);
    return told?.version !== owner.version || (told.line !== owner.line && this.beat.take(s, nowMs));
  }

  push(s: ShardSession, out: ServerMessage[]): void {
    const { version, line, news } = this.owners.get(s.accountId)!;
    // (A socket that has come back is another session: it is told of every way anew.)
    const since = this.told.get(s)?.version ?? 0;
    this.told.set(s, { version, line });
    const runs = this.of(s.accountId);
    const goals = runs.map((r) => r.record);
    const answers = news.filter((n) => !n.sent && n.to.page === s.token);
    for (const n of answers) n.sent = true;
    const ways = runs.flatMap(({ record: { id, state }, way }) => (way !== null && way.version > since && (state === 'flying' || state === 'waiting') && !answers.some((n) => n.version === way.version) ? [{ goal: id, cmdId: null, answer: way.answer }] : []));
    // (Those that came together are told one by one: somebody waits for each.)
    const plans = [...answers.map(({ to, goal, answer }) => ({ goal, cmdId: to.id, answer })), ...ways];
    for (const plan of plans.length > 0 ? plans : [null]) out.push({ type: 'goals', goals, plan });
  }

  /** A command is sent again over a new line: what came of it went to one that is gone. */
  again(owner: AccountId, by: Command): void {
    const o = this.owners.get(owner);
    const unheard = o?.news.find((n) => same(n.to, by));
    if (o === undefined || unheard === undefined) return;
    unheard.sent = false;
    o.version++;
  }

  private of(owner: AccountId): Run[] {
    return [...this.runs.values()].filter((r) => r.record.owner === owner).sort((a, b) => a.record.at - b.record.at || byId(a, b));
  }

  // ---------------------------------------------------------------------------------------------- what an owner asks

  /** Carries out what an owner asks. Null: it is done, or under way and the plan says how it went; else why not. */
  ask(owner: AccountId, ask: Ask, by: Command): string | null {
    this.up = this.deps.u.up;
    if (ask.kind === 'set') return this.set(owner, ask, by);
    if (ask.kind === 'preview') return this.preview(owner, ask, by);
    if (ask.kind === 'takeBack') {
      this.takeBack(owner, { page: by.page, id: ask.cmdId });
      return null;
    }
    const run = this.runs.get(ask.id);
    if (run === undefined || run.record.owner !== owner) return NO_GOAL;
    if (ask.kind === 'cancel') {
      this.callOff(run);
      return null;
    }
    if (isOver(run)) return OVER;
    if (ask.kind === 'hold') {
      if (run.record.craft === null) return NOT_BEGUN;
      this.hold(run, 'owner', YOURS);
      return null;
    }
    if (run.record.state === 'waiting') return GOES_ON;
    this.begin(run, { by, instead: null });
    return null;
  }

  private callOff(run: Run): void {
    const { id, owner, craft } = run.record;
    this.forget(run, CALLED_OFF);
    this.leave(run);
    if (!isOver(run)) this.deps.log('goal-over', { goal: id, owner, craft, state: 'cancelled', reason: null });
    this.drop(run);
  }

  /** The ship goes on as if this had never been asked. */
  private takeBack(owner: AccountId, by: Command): void {
    for (const run of this.of(owner)) {
      const { asked, was } = run;
      if (same(asked?.by, by)) {
        this.say(owner, by, noWay(CALLED_OFF));
        run.asked = null;
        run.turn++;
        this.goesOn(run, asked!);
      } else if (same(asked?.before?.by, by)) {
        this.say(owner, by, noWay(CALLED_OFF));
        asked!.before = null;
      } else if (asked === null && same(was?.by, by)) this.goBack(run, was!);
      else continue;
      return;
    }
  }

  /** The way had been found by the time it was taken back: from here the goal is at what it was at then. */
  private goBack(run: Run, { fresh, record: had, over, left, way }: Was): void {
    if (fresh) return this.callOff(run);
    const { record } = run;
    // (It may have been over at once.)
    this.going.add(run);
    const flies = run.flight !== null && had.state !== 'held' && had.craft === record.craft && over === null;
    if (!flies) this.rest(run);
    Object.assign(record, had, { state: flies ? 'flying' : had.state === 'held' ? 'held' : 'waiting', leg: null, dueUpMs: null } satisfies Partial<GoalRecord>);
    Object.assign(run, { was: null, over: null, left, change: null, first: null, again: 0, way: way && { ...way, version: this.ownerOf(record.owner).version + 1 } } satisfies Partial<Run>);
    if (over !== null) return this.end(run, over.state, over.reason);
    if (flies) this.fly(run, null, run.engaged);
    this.arm(run);
    this.touch(run);
  }

  private set(owner: AccountId, ask: SetAsk, by: Command): string | null {
    const { u } = this.deps;
    const given = ask.id === null ? undefined : this.runs.get(ask.id);
    if (ask.id !== null && given?.record.owner !== owner) return NO_GOAL;
    if (given !== undefined && isOver(given)) return OVER;
    const { enter } = ask;
    const mine = this.mineOf(owner, enter);
    const no = this.refusal(owner, ask.tasks, mine, enter);
    if (no !== null) return no;
    const after = [...new Set(ask.after)];
    if (after.length > UNDER_WAY + WAITING || after.some((id) => id === ask.id || this.runs.get(id)?.record.owner !== owner)) return 'It is to wait for a goal that is not there.';
    const entered = enter?.kind === 'craft' ? { tasks: ask.tasks, waits: null } : settleEntered(ask.tasks, this.crafts(owner, mine, null));
    if (entered.waits !== null) return entered.waits;
    const tasks = this.withLoads(owner, entered.tasks);
    const craft = enter?.kind === 'craft' ? null : idOf(tasks[0]!);
    const rival = craft === null ? undefined : [...this.going].find((r) => r.flight !== null && r.record.owner !== owner && r.record.craft === craft);
    if (rival !== undefined) {
      if (this.no(rival.record.owner, craft!) === null) return 'Somebody else has given it a goal.';
      this.end(rival, 'failed', NOT_YOURS);
    }
    // One craft has one goal: a new wish for it is that goal's from as soon as there is a way to it. (One that is to come after others comes after that goal too.)
    const its = craft === null || after.length > 0 ? [] : this.of(owner).filter((r) => !isOver(r) && shipOf(r) === craft);
    const has = given ?? its.find((r) => r.record.after.length === 0) ?? its[0];
    if (has !== undefined) {
      if (enter?.kind === 'craft' || after.length > 0) return 'It is under way already: call it off first.';
      if (has.record.craft === null && launchOf(has) !== null) return NOT_BEGUN;
      this.begin(has, { by, instead: { tasks, coast: ask.coast }, fresh: has.asked?.fresh });
      return null;
    }
    if ([...this.going].filter((r) => r.record.owner === owner).length >= UNDER_WAY + WAITING) return `You have ${UNDER_WAY + WAITING} goals under way and waiting: call one off first.`;
    const record: GoalRecord = {
      format: 1, id: this.newId(owner), owner, enter: enter?.kind === 'craft' ? enter : null, craft, tasks, task: 0, after: after.filter((id) => this.runs.get(id)!.record.state !== 'done'), at: u.up,
      state: 'waiting', heldBy: null, dueUpMs: null, reason: null, leg: null, coast: ask.coast, learned: {}, failures: 0, endsUpMs: u.up + (ask.coast === 'live' ? LIVE_MS : DAY_MS), version: 1,
    };
    const run = newRun(record);
    this.add(run);
    this.touch(run);
    if (craft !== null && record.after.length === 0 && !('waits' in this.settleOn(run))) this.begin(run, { by, instead: null, fresh: true });
    return null;
  }

  /** The craft a goal calls its own before it has one: that of its station, else where its owner sits. */
  private mineOf(owner: AccountId, enter: EnterRequest | null): CraftId | null {
    if (enter !== null) return enter.kind === 'station' ? enter.craft : null;
    const { u, host } = this.deps;
    const vesselId = sessionOf(u, owner)?.vesselId ?? null;
    if (vesselId === null) return null;
    const rec = u.vessels.get(vesselId);
    return host.islandOfMember(vesselId)?.island.seatOf(owner)?.craftId ?? (rec?.crafts.find((c) => c.command && c.ownerId === owner) ?? rec?.crafts.find((c) => c.command))?.craftId ?? null;
  }

  /** What cannot be asked for at all. (Whether there is a way to it is the planner's to say.) */
  private refusal(owner: AccountId, tasks: readonly Task[], mine: CraftId | null, enter: EnterRequest | null): string | null {
    if (enter !== null && enter.kind !== 'craft' && enter.kind !== 'station') return 'A goal begins with a launch or with a ship that is there.';
    if (tasks.length === 0 || tasks.length > MOST_TASKS || !finite(tasks)) return 'That is no goal.';
    for (const task of tasks) {
      for (const ref of craftsOf(task)) {
        if (typeof ref === 'string' && (ref === '' || ref.length > ID_MAX)) return NO_CRAFT;
        const other = goalOf(ref);
        if (other !== null && this.runs.get(other)?.record.owner !== owner) return 'It names a goal that is not there.';
      }
      if (task.craft === 'mine' ? mine === null : false) {
        if (enter?.kind === 'craft') continue;
        return 'You sit at no controls.';
      }
      const id = task.craft === 'mine' ? mine : task.craft;
      if (typeof id !== 'string' || !isCraftId(id)) continue;
      const no = this.no(owner, id);
      if (no !== null) return no;
    }
    return null;
  }

  /** Why somebody's goal cannot fly a craft; null: it can. Whoever may today may not have tomorrow: it is asked before every seat. */
  private no(owner: AccountId, craft: CraftId): string | null {
    const { u } = this.deps;
    const found = findCraft(u, craft);
    if (found === null || found.rec.status === 'tombstone') return NO_CRAFT;
    if (!hasControls(u, found.craft)) return NO_CONTROLS;
    return may(u, owner, 'engageGoal', found.rec, found.craft) ? null : NOT_YOURS;
  }

  /**
   * Somebody else has the controls of a craft that is not this one's own: what is anybody's to take is theirs while they sit there, and for
   * as long as a lost link may come back. (A goal that flies it already flies on: whoever sits down beside it takes it by hand.)
   */
  private isTaken(owner: AccountId, craft: CraftId): boolean {
    const { u, host } = this.deps;
    const found = findCraft(u, craft);
    if (found === null || thingOf(u, found.rec, found.craft).owner === owner) return false;
    if ([...this.going].some(({ flight, record }) => flight !== null && record.owner === owner && record.craft === craft)) return false;
    const island = host.islandOfMember(found.rec.id)?.island;
    return this.aboard(found.rec.id).some((p) => {
      if (p.accountId === owner || !(hasHands(p) || (p.lostUpMs !== null && this.up - p.lostUpMs < AWAY_MS))) return false;
      const seat = island?.seatOf(p.principal) ?? null;
      return seat === null ? p.seatCraft === craft : seat.craftId === craft && seat.profile !== null;
    });
  }

  private newId(owner: AccountId): GoalId {
    const { u } = this.deps;
    for (;;) {
      const id = `goal-${u.nextNumber()}`;
      if (id !== owner && !this.runs.has(id) && !u.pilots.has(id) && !u.accounts.has(id)) return id;
    }
  }

  private preview(owner: AccountId, { enter, tasks }: Extract<Ask, { kind: 'preview' }>, by: Command): string | null {
    const mine = this.mineOf(owner, enter);
    const no = this.refusal(owner, tasks, mine, enter);
    if (no !== null) return no;
    const look = (goal: GoalId | '', from: Parameters<typeof askLook>[2]): null => {
      this.answered(null, askLook(this.pilot, { by: goal, name: owner }, from, (e) => this.broke(null, e)), (answer) => this.say(owner, by, answer));
      return null;
    };
    if (enter?.kind === 'craft') {
      const stands = this.deps.stand(enter);
      return typeof stands === 'string' ? stands : look('', () => this.asLaunched(owner, tasks, enter));
    }
    const settled = this.firstOf(tasks, this.crafts(owner, mine, null));
    if (typeof settled === 'string') return settled;
    const craft = idOf(settled);
    const barred = craft === null ? NO_CRAFT : this.no(owner, craft);
    if (barred !== null) return barred;
    if (this.isTaken(owner, craft!)) return HAS_HANDS;
    // (What the goal that has the craft now has booked is free for this one too: it would take its place.)
    return look(this.of(owner).find((r) => !isOver(r) && shipOf(r) === craft)?.record.id ?? '', () => {
      const at = this.lookAt(craft);
      return at === null ? NO_CRAFT : { look: at, goal: settled.goal };
    });
  }

  /** The first of these tasks with its craft by their ids; or what it waits for. */
  private firstOf(tasks: readonly Task[], crafts: Crafts): Task | string {
    const entered = settleEntered(tasks, crafts);
    const { tasks: settled, waits } = entered.waits === null ? settleTask(entered.tasks, 0, crafts) : entered;
    return waits ?? settled[0]!;
  }

  /** The ship of a launch as it will stand on its pad, and where it is to go first; or why it cannot. */
  private asLaunched(owner: AccountId, tasks: readonly Task[], enter: Launch): { look: CraftLook; goal: Goal } | string {
    const stands = this.deps.stand(enter);
    if (typeof stands === 'string') return stands;
    const look = stands();
    const { crafts } = look.vessel;
    const first = this.firstOf(tasks, this.crafts(owner, crafts[look.craft]!.craftId, this.loadsIn(crafts.map((c) => ({ craftId: c.craftId, vehicleId: c.vehicle.id })), enter)));
    return typeof first === 'string' ? first : { look, goal: first.goal };
  }

  /** (What comes later comes between two passes, where nobody catches what breaks: it is that goal's trouble there too.) */
  private answered(run: Run | null, answer: PlanAnswer | Promise<PlanAnswer>, then: (answer: PlanAnswer) => void): void {
    if (!(answer instanceof Promise)) return then(answer);
    const turn = run?.turn;
    void answer.then(then).catch((e) => {
      if (run === null || !this.going.has(run)) return this.broke(run, e);
      if (run.turn === turn) this.forget(run, BROKEN.reason);
      this.fault(run, e);
    });
  }

  private broke(run: Run | null, e: unknown): void {
    this.faults++;
    if (run !== null) run.record.failures++;
    this.deps.log('goal-fault', { goal: run?.record.id ?? null, leg: run?.record.leg?.kind ?? null, error: e instanceof Error ? (e.stack ?? e.message).slice(0, 2000) : String(e) });
  }

  // ---------------------------------------------------------------------------------------------- which craft is meant

  private crafts(owner: AccountId, mine: CraftId | null, loads: ReadonlyMap<string, CraftId> | null): Crafts {
    const other = (id: GoalId): Run | undefined => {
      const run = this.runs.get(id);
      return run?.record.owner === owner ? run : undefined;
    };
    return {
      mine,
      of: (goal) => other(goal)?.record.craft ?? null,
      load: (bays, of) => {
        const key = bays.join('/');
        if (of === null) return loads?.get(key) ?? null;
        const run = other(of);
        return run === undefined ? null : (this.loadsOfRun(run).get(key) ?? null);
      },
      // (Nobody keeps vehicles to carry things here yet.)
      carrier: () => null,
    };
  }

  /** What rides in each bay of a launch, by the bays from the launched vehicle inward. */
  private loadsIn(crafts: readonly { craftId: CraftId; vehicleId: string }[], { load }: Launch): Map<string, CraftId> {
    const out = new Map<string, CraftId>();
    const paths = [''];
    const left = crafts.slice(1);
    for (const l of loadsOf(this.deps.defs, load)) {
      const at = left.findIndex((c) => c.vehicleId === l.vehicle);
      const path = paths[l.by] === '' ? l.bay : `${paths[l.by]}/${l.bay}`;
      paths.push(path);
      if (at >= 0) out.set(path, left.splice(at, 1)[0]!.craftId);
    }
    return out;
  }

  /** (After a restart: what still rides in it.) */
  private loadsOfRun({ record, loads }: Run): ReadonlyMap<string, CraftId> {
    if (loads.size > 0 || record.craft === null || record.enter?.kind !== 'craft') return loads;
    const found = findCraft(this.deps.u, record.craft);
    if (found === null) return loads;
    for (const [bays, id] of this.loadsIn([found.craft, ...found.rec.crafts.filter((c) => c !== found.craft)], record.enter)) loads.set(bays, id);
    return loads;
  }

  /** With the ids of what has ridden in the launches of an owner's other goals: once it has left its bay nobody could tell any more which it was. */
  private withLoads(owner: AccountId, tasks: Task[]): Task[] {
    const { load } = this.crafts(owner, null, null);
    return tasks.reduce((all, _, i) => settleTask(all, i, { mine: null, of: () => null, load, carrier: () => null }).tasks, tasks);
  }

  /** The task under way begins: whatever it names has its id from here. */
  private settleOn({ record }: Run, tasks = record.tasks, task = record.task): Settled {
    const { tasks: settled, waits } = settleTask(tasks, task, this.crafts(record.owner, record.craft, null));
    if (waits !== null) return { waits };
    const craft = idOf(settled[task]!);
    const no = craft === null ? LOST : this.barred(record.owner, craft);
    return no === null ? { tasks: settled, craft: craft! } : { no };
  }

  /** What keeps a goal from a craft that was there when it was given. */
  private barred(owner: AccountId, craft: CraftId): string | null {
    const no = this.no(owner, craft);
    return no === NO_CRAFT ? LOST : no;
  }

  /** What the first task of a launch needs of others, while its rocket is still in the hangar: a pad is not for waiting. */
  private lackedAtLaunch({ record }: Run): string | null {
    const others = this.crafts(record.owner, 'its-own', null);
    return settleTask(record.tasks, 0, { ...others, load: (bays, of) => (of === null ? 'its-own' : others.load(bays, of)) }).waits;
  }

  // ---------------------------------------------------------------------------------------------- where craft are

  /** A craft now, wherever it is; null: there is none. */
  private lookAt(craft: CraftId | null): CraftLook | null {
    const { u, host } = this.deps;
    const rec = craft === null ? undefined : findCraft(u, craft)?.rec;
    if (rec === undefined || rec.status === 'tombstone') return null;
    let h = host.islandOfMember(rec.id);
    if (h !== null) {
      host.rouse(h);
      h = host.islandOfMember(rec.id);
      const m = h?.island.member(rec.id);
      const env = h?.island.environmentOf(rec.id);
      if (h && m && env) return indexed({ vessel: m.vessel, env, tick: h.island.tick }, craft!);
    }
    const at = host.farObject(rec.id);
    if (at === null) return null;
    const clock = rec.clockId === null ? undefined : u.clocks.get(rec.clockId);
    const tick = Math.max(rec.headTick, Math.floor(clock ? u.tickOf(clock) : u.liveTick()));
    const { far, object } = at;
    const { r, v } = host.farStateAt(far, object, tick);
    // (Which ground it is over, and then where that is at the tick.)
    const env = host.frames.aim(far.envOf(object, utOfTick(tick)), object.bodyId, r, utOfTick(tick));
    return indexed({ vessel: { ...object.vessel, r, v, q: this.attitude(object.vessel, object.bodyId, tick) }, env, tick }, craft!);
  }

  /** (What lies on its body turns with it, and is only turned when somebody comes near.) */
  private attitude(v: Vessel, body: string, tick: number): Quat {
    const at = standsAt(v);
    return at === null ? v.q : quat.normalize(quat.mul(this.deps.u.system.orientation(body, utOfTick(tick)), at.q));
  }

  private craftAt(id: CraftId, tick: number): CraftAt | null {
    const { u, host } = this.deps;
    const rec = findCraft(u, id)?.rec;
    if (rec === undefined || rec.status === 'tombstone') return null;
    const h = host.islandOfMember(rec.id);
    const m = h?.island.member(rec.id);
    if (h && m) {
      const { origin } = h.island.environmentOf(rec.id) ?? {};
      const s = host.memberStateAt(h, m, tick);
      const [r, v]: [Vec3, Vec3] = origin ? [v3.add(s.r, origin.r), v3.add(s.v, origin.v)] : [s.r, s.v];
      const { bodyId } = h.island;
      const known = s.exact ? tick : h.island.tick;
      return indexed({ vessel: m.vessel, body: bodyId, r, v, q: this.attitude(m.vessel, bodyId, known), tick: known }, id);
    }
    const at = host.farObject(rec.id);
    if (at === null) return null;
    const s = host.farStateAt(at.far, at.object, tick);
    return indexed({ vessel: at.object.vessel, body: at.object.bodyId, ...s, q: this.attitude(at.object.vessel, at.object.bodyId, tick), tick }, id);
  }

  private *about(body: string, r: Vec3, tick: number, reach: number, but: CraftId): Iterable<CraftId> {
    const { u, host } = this.deps;
    const own = findCraft(u, but)?.rec.id;
    const helm = (vesselId: string): CraftId | undefined => (vesselId === own ? undefined : u.vessels.get(vesselId)?.crafts[0]?.craftId);
    for (const h of host.islands.values()) {
      if (h.island.bodyId !== body) continue;
      for (const { vessel } of h.island.members) {
        const id = helm(vessel.id);
        if (id !== undefined) yield id;
      }
    }
    for (const { id: vesselId } of host.stillNear({ clockId: u.live.id, bodyId: body, at: r, tick, reach, resting: true, followed: [] })) {
      const id = helm(vesselId);
      if (id !== undefined) yield id;
    }
  }

  /** The same as what one runs into, and with them whoever is on their feet there. */
  private *around(body: string, r: Vec3, tick: number, reach: number, but: CraftId): Iterable<SeenThing> {
    const { u } = this.deps;
    const { system } = u;
    for (const id of this.about(body, r, tick, reach, but)) {
      const at = this.craftAt(id, tick);
      if (at !== null && v3.dist(at.r, r) <= reach + structureOf(at.vessel).boundingRadius) yield thingAt(carry(system, at, tick));
    }
    const size = u.rules.person?.size;
    if (!size) return;
    const turned = system.orientation(body, utOfTick(tick));
    const here = quat.rotateInv(turned, r);
    for (const [id, { doc, island, goneUpMs }] of u.persons) {
      // (Who sits is in what they sit in; who has gone stands nowhere.)
      if (doc.mode === 'station' || (goneUpMs !== null && island === null)) continue;
      const s = u.present?.whereIs(id);
      if (s?.bodyId !== body || v3.dist(s.p, here) > reach) continue;
      const p = quat.rotate(turned, s.p);
      yield { r: p, v: v3.cross(system.spin(body), p), q: quat.normalize(quat.mul(turned, quat.fromTo(v3.unitY(), s.up))), box: { at: [0, size.h / 2, 0], half: [size.r, size.h / 2, size.r] }, person: true };
    }
  }

  /** What the goal does that flies a craft, or one joined to it. */
  private errand(id: CraftId): Errand | null {
    const rec = findCraft(this.deps.u, id)?.rec;
    for (const { flight, record } of this.going) if (flight !== null && rec?.crafts.some((c) => c.craftId === record.craft)) return flight.errand;
    return null;
  }

  /** Everybody books a place in up-time, whatever clock they are on; a pad has its timetable in the ticks that all clocks share. */
  private booked(place: Booking['place'], span: Booking['span'], tick: number): Booking['span'] {
    const { u } = this.deps;
    if ('upMs' in span || ('kind' in place && place.kind === 'slot' && padsOf(u).has(`${place.settlement}/${place.slot}`))) return span;
    const [from, to] = span.ticks.map((t) => u.up + secondsOf(t - tick) * 1000) as [number, number];
    return { upMs: [from, to] };
  }

  private empty(body: string, lat: number, lon: number, distance: number): boolean {
    const { u, terrain } = this.deps;
    const dir = dirFromLatLon(lat, lon);
    const p = v3.scale(dir, u.system.body(body).radius + (terrain.bodyLoaded(body) ? terrain.stableHeightAt(body, dir, 0) : 0));
    const { resting, persons } = u;
    if (resting.around(body, lat, lon, distance).length > 0 || resting.fixtures.touching(body, p, distance).length > 0) return false;
    return ![...persons.values()].some(({ doc: { frame, p: at } }) => frame.kind === 'body' && frame.body === body && v3.dist(at, p) < distance);
  }

  // ---------------------------------------------------------------------------------------------- a goal begins, and lets go

  /** It will not be done, and whoever asked for it waits for the answer. */
  private refuse({ record }: Run, asked: Asked | null | undefined, why: string): void {
    for (let a = asked; a; a = a.before) if (a.by !== null) this.say(record.owner, a.by, noWay(why));
  }

  /** Whatever is asked of it and has no plan yet is given up. */
  private forget(run: Run, why: string): void {
    this.refuse(run, run.asked, why);
    run.asked = null;
    run.turn++;
  }

  /** Without what was asked of it last it is the turn of what was asked before that; and without any it is gone, or over. False: it stays at what it is at. */
  private goesOn(run: Run, { fresh, before }: Asked): boolean {
    if (before) this.begin(run, before);
    else if (fresh === true) this.drop(run);
    else if (run.over !== null) this.end(run, run.over.state, run.over.reason);
    else return false;
    return true;
  }

  /** Auto is pressed: a plan from here, and only with one is anything changed. Until then whoever flies the craft flies on. */
  private begin(run: Run, { by, instead, fresh }: Asked): void {
    const { record } = run;
    const { task } = record;
    const turn = ++run.turn;
    // (One wish back is far enough: who presses ten times in a row has seen what became of the first.)
    const before = run.asked && { ...run.asked, before: null };
    this.refuse(run, run.asked?.before, NEWER);
    const asked: Asked = (run.asked = { by, instead, fresh, before });
    const wanted = (): boolean => this.runs.get(record.id) === run && run.turn === turn;
    const refused = (answer: PlanAnswer & { ok: false }): void => {
      run.asked = null;
      this.say(record.owner, by, answer, instead === null && fresh !== true ? run : null);
      if (this.goesOn(run, asked) || instead !== null || record.state !== 'held') return;
      record.reason = answer.reason;
      // (It has tried by itself: from here on its owner says when.)
      if (by === null) record.heldBy = 'plan';
      this.touch(run);
    };
    const settled = this.settleOn(run, instead?.tasks, instead === null ? task : 0);
    if (!('craft' in settled)) return refused(noWay('no' in settled ? settled.no : settled.waits));
    const { craft } = settled;
    const { goal: next } = settled.tasks[instead === null ? task : 0]!;
    if (this.isTaken(record.owner, craft)) return refused(noWay(HAS_HANDS));
    const look = this.lookAt(craft);
    if (look === null) return refused(noWay(LOST));
    /** Until there was a plan much may have happened: what it goes on with is another task by now, or its ship is gone. */
    const late = (): boolean => instead === null && record.task !== task;
    const barred = (): string | null => this.barred(record.owner, craft) ?? (this.isTaken(record.owner, craft) ? HAS_HANDS : null);
    // (A goal that is replaced keeps what it has booked until the new one has its own: `book` takes the place of the last.)
    this.answered(run, askPlan(this.pilot, { by: record.id, books: () => wanted() && !late() && barred() === null, turn: { name: record.id, looks: false } }, look, instead === null && run.flight !== null ? run.flight.goal : next, (e) => this.broke(run, e)), (answer) => {
      if (!wanted()) return;
      if (late()) {
        run.asked = asked.before ?? null;
        return this.begin(run, asked);
      }
      const no = barred();
      if (no !== null) return refused(noWay(no));
      if (!answer.ok) return refused(answer);
      const goal = run.flight?.goal;
      // (Of a stay only what is left of it is still to come.)
      const rest = (tasks: Task[]): Task[] => (goal === undefined ? tasks : tasks.map((t, i) => (i === record.task ? { ...t, goal } : t)));
      const { craft: last, after, coast, at, endsUpMs, state, heldBy, reason } = record;
      run.was = by && { by, fresh: fresh === true, record: { craft: last, tasks: rest(record.tasks), task: record.task, after, coast, at, endsUpMs, state, heldBy, reason }, over: run.over, left: run.left, way: run.way };
      run.asked = run.over = null;
      this.refuse(run, asked.before, NEWER);
      this.say(record.owner, by, answer, run);
      record.tasks = instead === null ? rest(settled.tasks) : settled.tasks;
      if (instead !== null) {
        record.task = 0;
        record.coast = instead.coast;
        record.after = [];
        run.faults = 0;
        record.at = this.up;
        record.endsUpMs = this.up + (instead.coast === 'live' ? LIVE_MS : DAY_MS);
      }
      run.change = record.reason = run.left === null ? null : difference(run.left, answer.plan);
      run.left = null;
      record.heldBy = null;
      if (run.flight !== null && craft === record.craft) {
        // (From plan to plan the ship passes through no hands.)
        this.fly(run, answer, 'due');
      } else {
        if (run.flight !== null) this.leave(run);
        record.craft = craft;
        record.state = 'waiting';
        record.dueUpMs = null;
        run.again = 0;
        run.lacks = false;
        run.first = answer;
      }
      this.arm(run);
      this.touch(run);
    });
  }

  /** Something flies it from here. */
  private fly(run: Run, first: PlanAnswer | null, engaged: Run['engaged']): void {
    Object.assign(run, { flight: openGoal(run.record, this.pilot, first, (e) => this.broke(run, e), (flight) => run.flight === flight), first: null, dueTick: -Infinity, engaged, launch: false, wait: null, wishes: 0, groundSince: null, keptOut: null, lacks: false });
    run.record.state = 'flying';
    run.record.heldBy = null;
    run.record.dueUpMs = null;
  }

  /** Its seat and its place among those that fly are free. What is asked of it is asked still. The levers stay where the plan had them for whoever else sits there. */
  private leave(run: Run): void {
    const { u, host, launchOver } = this.deps;
    const { id } = run.record;
    if (run.launch || u.queue.some((q) => q.principal === id)) launchOver(id);
    Object.assign(run, { flight: null, first: null, launch: false, wait: null, engaged: 'no' });
    this.stir();
    this.pilot.bookings.release(id);
    this.pilot.ground.release(id);
    const pilot = u.pilots.get(id);
    if (pilot === undefined) return;
    // (Time goes on at 1x for whoever stays aboard.)
    const clock = pilot.clockId === null ? undefined : u.clocks.get(pilot.clockId);
    if (clock !== undefined && clock.requestedRate > 1 && this.aboard(pilot.vesselId).length > 0) u.timeRequest(id, u.tickOf(clock), { kind: 'setRate', warpIndex: 0 });
    u.closeGoal(id);
    host.settle();
  }

  /** Something has changed that a goal may have waited for: each looks again. */
  private stir(): void {
    for (const run of this.going) if (run.lacks) Object.assign(run, { lacks: false, again: 0 });
  }

  /** It sits in a ship on its pad and nobody else does: whoever leaves such a ship gives the pad back, and the ship with it. */
  private keepsPad({ record: { id, craft } }: Run): boolean {
    const { u } = this.deps;
    const rec = craft === null ? undefined : findCraft(u, craft)?.rec;
    return rec !== undefined && rec.pad !== null && rec.landed && u.pilots.get(id)?.vesselId === rec.id && this.aboard(rec.id).length === 0;
  }

  /** Nothing flies it any more. On its pad it stays seated, as the ship would go with it. */
  private rest(run: Run): void {
    if (!this.keepsPad(run)) return this.leave(run);
    run.flight = null;
    this.stir();
  }

  private hold(run: Run, by: 'hand' | 'owner', reason: string): void {
    this.forget(run, reason);
    run.was = null;
    if (run.over !== null) return this.end(run, run.over.state, run.over.reason);
    const { record, flight } = run;
    if (flight !== null) {
      run.left = this.leftOf(run);
      const { goal } = flight;
      record.tasks = record.tasks.map((task, i) => (i === record.task ? { ...task, goal } : task));
    }
    this.rest(run);
    Object.assign(record, { state: 'held', heldBy: by, dueUpMs: null, leg: null, reason } satisfies Partial<GoalRecord>);
    this.arm(run);
    this.touch(run);
  }

  private leftOf(run: Run): Run['left'] {
    try {
      const look = this.lookAt(run.record.craft);
      return look === null ? null : (run.flight?.left(look) ?? null);
    } catch (e) {
      this.broke(run, e);
      return null;
    }
  }

  private end(run: Run, state: 'done' | 'failed', reason: string | null): void {
    const { record, asked } = run;
    if (asked?.instead) {
      // (Something else has been asked of it: with a way to that it goes on, and only without one it is over.)
      if (run.over !== null) return;
      run.over = { state, reason };
      if (asked.before?.instead === null) {
        this.refuse(run, asked.before, reason ?? OVER);
        asked.before = null;
      }
      this.rest(run);
      Object.assign(record, { state: 'waiting', reason: null, heldBy: null, dueUpMs: null, leg: null } satisfies Partial<GoalRecord>);
      this.arm(run);
      return this.touch(run);
    }
    this.forget(run, reason ?? OVER);
    this.leave(run);
    Object.assign(record, { state, reason, heldBy: null, dueUpMs: null, leg: null, endsUpMs: this.up } satisfies Partial<GoalRecord>);
    this.arm(run);
    this.touch(run);
    this.going.delete(run);
    this.save(run);
    if (state === 'done') {
      for (const other of this.going) {
        if (!other.record.after.includes(record.id)) continue;
        other.record.after = other.record.after.filter((id) => id !== record.id);
        this.touch(other);
      }
    }
    this.trim(record.owner);
    this.deps.log('goal-over', { goal: record.id, owner: record.owner, craft: record.craft, state, reason });
  }

  // ---------------------------------------------------------------------------------------------- a pass

  /** Once a pass, before the islands are stepped. */
  pass(upMs: number): void {
    const { now, host } = this.deps;
    const t0 = now();
    this.up = upMs;
    let looked = 0;
    this.begun = this.begun.filter((at) => upMs - at < PASSES_OVER_MS);
    this.busy = { all: 0, of: new Map() };
    for (const run of this.going) {
      const turn = run.flight !== null || run.launch;
      if (turn) this.busy.all++;
      if (turn || isParked(run)) this.busy.of.set(run.record.owner, (this.busy.of.get(run.record.owner) ?? 0) + 1);
    }
    // (Whoever has a time to keep comes before whoever has none, and then in the order they were asked for.)
    const due = (r: Run): number => (r.record.state === 'flying' ? -Infinity : (r.record.dueUpMs ?? Infinity));
    for (const run of [...this.going].sort((a, b) => (due(a) === due(b) ? a.record.at - b.record.at || byId(a, b) : due(a) - due(b)))) {
      if (!this.going.has(run)) continue;
      try {
        if (run.flight !== null) looked++;
        this.tend(run);
      } catch (e) {
        this.fault(run, e);
      }
      if (run.dirty && upMs - run.savedUp >= SAVED_EVERY_MS && this.going.has(run)) this.save(run);
    }
    if (upMs - this.clearedUp >= CLEARED_EVERY_MS) {
      this.clearedUp = upMs;
      for (const run of [...this.runs.values()]) if (isOver(run) && upMs - run.record.endsUpMs >= KEPT_MS) this.drop(run);
    }
    host.settle();
    this.lastMs = now() - t0;
    if (looked > 0) this.cost += (this.lastMs / looked - this.cost) * 0.02;
  }

  /** What broke is this goal's alone: it begins again from where its craft is, and after some of them it is over. */
  private fault(run: Run, e: unknown): void {
    this.broke(run, e);
    run.faults = this.up - run.faultUp > WELL_MS ? 1 : run.faults + 1;
    run.faultUp = this.up;
    run.again = this.up + AFTER_FAULT_MS;
    if (run.faults >= MOST_FAULTS) this.end(run, 'failed', BROKEN.reason);
    else if (run.flight !== null) this.fly(run, null, run.engaged);
    if (!isOver(run)) this.touch(run);
  }

  private tend(run: Run): void {
    const { record } = run;
    const { u } = this.deps;
    if (this.up >= record.endsUpMs) {
      const why = [TOO_LONG, waitsFor(record) ?? []].flat().join(' ');
      if (run.flight === null || this.up >= record.endsUpMs + STOPPING_MS) return this.end(run, 'failed', why);
      this.stop(run, run.flight, why);
    }
    const ship = shipOf(run);
    if (ship !== null) {
      const no = this.no(record.owner, ship);
      if (no === NO_CRAFT) return this.end(run, 'failed', LOST);
      // (A ship is not let go of in the middle of a burn: it is brought to where it can be left.)
      if (no !== null && run.flight !== null) this.stop(run, run.flight, no);
    }
    if (record.state === 'flying' || record.reason !== null) run.muteSince = null;
    else run.muteSince ??= this.up;
    if (record.reason !== TURN) run.turnSince = null;
    if (this.up < run.again) return;
    if (record.state === 'held') this.held(run);
    else if (record.state === 'waiting') this.waits(run);
    else if (this.deps.leaving?.() && this.stands(record.craft)) this.because(run, UPDATE);
    else if (run.flight !== null) this.step(run, run.flight);
  }

  /** The ship is at rest on a pad or anywhere else, and no engine of it runs. */
  private stands(craft: CraftId | null): boolean {
    const rec = craft === null ? undefined : findCraft(this.deps.u, craft)?.rec;
    return rec !== undefined && rec.landed && !rec.integrated;
  }

  /** Its flight only goes on to where the craft can be left, and not for long. */
  private stop(run: Run, flight: GoalFlight, why: string): void {
    if (flight.stopping !== null) return;
    flight.giveUp(why);
    run.dueTick = -Infinity;
    run.record.endsUpMs = Math.min(run.record.endsUpMs, this.up);
  }

  /** The people aboard a vessel, at its controls or not. */
  private aboard(vesselId: string | null): PilotRec[] {
    return vesselId === null ? [] : this.deps.u.pilotsAboard(vesselId, true).filter((p) => p.kind === 'session');
  }

  /** What was taken by hand goes on by itself once nobody is there to fly it. */
  private held(run: Run): void {
    const { record } = run;
    if (record.heldBy !== 'hand' || run.asked !== null) return;
    const people = this.aboard(findCraft(this.deps.u, record.craft!)!.rec.id);
    if (people.every((p) => !hasHands(p) && p.lostUpMs !== null && this.up - p.lostUpMs >= AWAY_MS)) this.begin(run, { by: null, instead: null });
  }

  private because(run: Run, reason: string): void {
    if (run.record.reason === reason) return;
    run.record.reason = reason;
    this.touch(run);
  }

  private waits(run: Run): void {
    const { record } = run;
    const { u } = this.deps;
    if (run.asked !== null) return;
    const launch = record.craft === null ? launchOf(run) : null;
    if (launch !== null && (run.launch || u.pilots.has(record.id))) return this.launching(run, launch);
    if (record.after.length > 0) {
      const [first] = record.after.map((id) => this.runs.get(id));
      return this.because(run, first === undefined ? 'It waits for a goal that was called off.' : first.record.state === 'failed' ? 'It waits for a goal that has failed.' : 'It waits for another goal to be done.');
    }
    run.lacks = false;
    if (isParked(run) && this.up < record.dueUpMs! && (record.craft === null || this.aboard(findCraft(u, record.craft)!.rec.id).length === 0)) return;
    if (launch !== null) {
      if (this.deps.leaving?.()) return this.staysFor(run);
      const lacked = this.lackedAtLaunch(run);
      if (lacked !== null) return this.lacking(run, lacked);
      return this.turnFor(run) ? this.launching(run, launch) : this.queues(run);
    }
    const settled = this.settleOn(run);
    if ('no' in settled) return this.end(run, 'failed', settled.no);
    if ('waits' in settled) return this.lacking(run, settled.waits);
    if ([...this.going].some((r) => r !== run && shipOf(r) === settled.craft && (r.flight !== null || (r.record.owner === record.owner && isParked(r))))) return this.lacking(run, HAS_GOAL);
    if (this.deps.leaving?.() && this.stands(settled.craft)) return this.staysFor(run);
    // (On its pad it is in the way of those that wait for one: they may be the very goals whose turn it is.)
    if (!this.keepsPad(run) && !this.turnFor(run)) return this.queues(run);
    this.board(run, settled);
  }

  /** Its ship stands, or is not built yet: the next server sets it going. */
  private staysFor(run: Run): void {
    run.again = this.up + SEAT_MS;
    this.because(run, UPDATE);
  }

  /** What it needs is not there. Meanwhile it sits nowhere, so its ship lies still as anybody's does who has left it. */
  private lacking(run: Run, why: string): void {
    if (this.deps.u.pilots.has(run.record.id) && !this.keepsPad(run)) this.leave(run);
    run.lacks = true;
    run.again = this.up + SEAT_MS;
    this.because(run, why);
  }

  /** (Behind goals of its owner: nobody stays awake for it when those are all parked, and it looks again when one of them is over.) */
  private queues(run: Run): void {
    run.lacks = this.under(run) >= UNDER_WAY;
    run.turnSince ??= this.up;
    this.because(run, TURN);
  }

  /** Other goals of its owner that are under way. */
  private under(run: Run): number {
    return (this.busy.of.get(run.record.owner) ?? 0) - (isParked(run) ? 1 : 0);
  }

  /** Whether another goal may begin to fly now. What a session launches or flies never waits for this. */
  private turnFor(run: Run): boolean {
    return this.under(run) < UNDER_WAY && this.busy.all < this.most(this.busy.all);
  }

  /** It has taken its turn. */
  private took(run: Run): void {
    const { all, of } = this.busy;
    this.busy.all = all + 1;
    if (!isParked(run)) of.set(run.record.owner, (of.get(run.record.owner) ?? 0) + 1);
    this.begun.push(this.up);
  }

  private most(active: number): number {
    const room = this.p95 > PASS_MS ? 0 : Math.floor((PASS_MS - this.p95) / Math.max(this.cost, 0.01)) - this.begun.length;
    return Math.min(MOST_FLYING, active + Math.max(0, room));
  }

  /** How long a pass took, all of it. */
  passed(ms: number, upMs: number): void {
    this.passes.push({ up: upMs, ms });
    if (this.passes.length % 30 !== 0) return;
    this.passes = this.passes.filter((p) => upMs - p.up < PASSES_OVER_MS);
    const sorted = this.passes.map((p) => p.ms).sort((a, b) => a - b);
    this.p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
  }

  // ---------------------------------------------------------------------------------------------- from the pad to the seat

  /** The ground it needs has been awaited for too long. */
  private noGround(run: Run): boolean {
    run.groundSince ??= this.up;
    return this.up - run.groundSince > GROUND_MS;
  }

  private launching(run: Run, enter: Launch): void {
    const { u, siteReady, launch } = this.deps;
    const { record } = run;
    const pilot = u.pilots.get(record.id);
    if (pilot !== undefined && pilot.vesselId !== null) return this.entered(run, enter, u.vessels.get(pilot.vesselId)!);
    // (After a restart: what waits in the queue waits there on.)
    const queued = u.queue.find((q) => q.principal === record.id);
    if (queued !== undefined) {
      run.launch = true;
      return this.because(run, this.deps.leaving?.() ? UPDATE : queued.toldPosition > 1 ? `Waits for a pad: number ${queued.toldPosition} in line.` : 'Waits for its pad.');
    }
    if (run.launch) return this.end(run, 'failed', run.refused ?? 'It was not launched: its pad was given to somebody else.');
    if (!siteReady(enter.site)) {
      if (this.noGround(run)) this.end(run, 'failed', NO_GROUND);
      return;
    }
    run.groundSince = null;
    if (!run.timely) return this.timed(run, enter);
    actFor(u, record.id, record.owner);
    run.refused = null;
    const no = launch(record.id, enter);
    if (no !== null) return this.end(run, 'failed', no);
    this.took(run);
    run.launch = true;
  }

  /** Until the ground has turned under its orbit it waits without a rocket: no pad is lent for that long. */
  private timed(run: Run, enter: Launch): void {
    const { record } = run;
    const turn = ++run.turn;
    const goes = (): void => {
      run.timely = true;
      record.dueUpMs = null;
      this.arm(run);
    };
    // (Who has chosen the time of the launch has it; and what stands in its way is told by the launch itself.)
    const at = enter.slot.kind === 'live' ? this.asLaunched(record.owner, record.tasks, enter) : null;
    if (at === null || typeof at === 'string') return goes();
    run.asked = { by: null, instead: null };
    this.answered(run, askPlan(this.pilot, { by: record.id, books: false, turn: { name: record.id, looks: false } }, at.look, at.goal, (e) => this.broke(run, e)), (answer) => {
      if (this.runs.get(record.id) !== run || run.turn !== turn) return;
      run.asked = null;
      const first = answer.ok ? answer.plan.legs[0] : undefined;
      const wait = first?.exit.landed === true && first.clock.until !== null ? secondsOf(first.clock.until - at.look.tick) : 0;
      if (wait < PARK_S) return goes();
      record.dueUpMs = this.up + (wait - PAD_S) * 1000;
      // (Its time counts from when it goes.)
      record.endsUpMs += wait * 1000;
      this.because(run, 'Waits for its time.');
      this.arm(run);
      this.touch(run);
    });
  }

  /** What the directory says to a goal that asked for a pad. */
  private heard(e: Effect): void {
    if (e.kind !== 'seatResult' || e.ok) return;
    const run = this.runs.get(e.accountId);
    if (run !== undefined) run.refused = e.reason;
  }

  /** It stands on its pad: what it was to do with 'mine' and its loads it does with these. */
  private entered(run: Run, enter: Launch, rec: VesselRec): void {
    const { record } = run;
    const { u } = this.deps;
    record.craft = rec.crafts[0]!.craftId;
    run.loads = this.loadsIn(rec.crafts, enter);
    const { tasks, waits } = settleEntered(record.tasks, this.crafts(record.owner, record.craft, run.loads));
    if (waits !== null) return this.end(run, 'failed', waits);
    record.tasks = tasks;
    run.launch = false;
    this.deps.launchOver(record.id);
    for (const other of this.going) {
      if (other.record.owner !== record.owner || !goalsIn(other.record).includes(record.id)) continue;
      other.record.tasks = this.withLoads(record.owner, other.record.tasks);
      this.touch(other);
    }
    this.stir();
    // (The stay on the pad counts from here.)
    u.flownTo(record.id);
    this.takeUp(run);
  }

  /** The task that is next begins with the craft it names, or waits for it: it may still come. */
  private takeUp(run: Run): void {
    const { record } = run;
    const settled = this.settleOn(run);
    if ('no' in settled) return this.end(run, 'failed', settled.no);
    if ('waits' in settled) {
      this.lacking(run, settled.waits);
      return this.touch(run);
    }
    record.tasks = settled.tasks;
    if (settled.craft === record.craft && this.deps.u.pilots.get(record.id)?.vesselId) {
      record.reason = null;
      this.fly(run, null, run.engaged === 'yes' ? 'yes' : 'due');
    } else {
      this.leave(run);
      record.craft = settled.craft;
      record.state = 'waiting';
    }
    this.touch(run);
  }

  /** Sits down at the helm of the craft its task names, wherever that is. */
  private board(run: Run, { tasks, craft: id }: Extract<Settled, { craft: CraftId }>): void {
    const { record, first } = run;
    const { u, host, padReady } = this.deps;
    const { rec, craft } = findCraft(u, id)!;
    if (rec.pad !== null && rec.holder.kind !== 'island' && !padReady(rec.pad, craft.vehicleId)) {
      if (this.noGround(run)) this.end(run, 'failed', NO_GROUND);
      return;
    }
    run.groundSince = null;
    if (this.isTaken(record.owner, id)) return this.keptOut(run, HAS_HANDS);
    actFor(u, record.id, record.owner);
    const seat = u.attach(record.id, rec.id, null, id);
    host.settle();
    if (!seat.ok) return this.keptOut(run, `${seat.reason}.`);
    this.took(run);
    record.tasks = tasks;
    record.craft = id;
    if (rec.pad !== null) u.flownTo(record.id);
    // (A plan is flown from where it was made.)
    const clock = u.clocks.get(seat.clockId);
    const fresh = first?.ok === true && clock !== undefined && Math.abs(u.tickOf(clock) - first.plan.madeAt) < ticksOf(5);
    record.reason = run.change;
    run.change = null;
    this.fly(run, fresh ? first : null, 'due');
    this.arm(run);
    this.touch(run);
  }

  private keptOut(run: Run, why: string): void {
    run.keptOut ??= this.up;
    run.lacks = this.up - run.keptOut >= KEPT_OUT_MS;
    run.again = this.up + SEAT_MS;
    this.because(run, why);
  }

  // ---------------------------------------------------------------------------------------------- at the controls

  private step(run: Run, flight: GoalFlight): void {
    const { u, host, defs } = this.deps;
    const { record } = run;
    const found = findCraft(u, record.craft!)!;
    const pilot = u.pilots.get(record.id);
    if (pilot === undefined || pilot.vesselId === null || pilot.vesselId !== found.rec.id) {
      // (It was put out of its seat, or its craft went on without the one it sat in.)
      run.flight = null;
      record.state = 'waiting';
      run.again = this.up + SEAT_MS;
      return this.touch(run);
    }
    const clock = u.clocks.get(pilot.clockId!)!;
    // (Home again, what was to come at a tick of the clock it has left would come hours late.)
    if (run.clock !== clock.id) Object.assign(run, { clock: clock.id, dueTick: -Infinity, partedUntil: -Infinity } satisfies Partial<Run>);
    const people = this.aboard(found.rec.id);
    const manned = people.some(hasHands);
    const changed = manned !== run.manned;
    run.manned = manned;
    if (!changed && !flight.answered && (run.dueTick === null || u.tickOf(clock) < run.dueTick)) return;
    let h = host.islandOfMember(pilot.vesselId);
    // (At a high warp it is on rails and nobody's hands are on it; the clock stops before anything is to be done.)
    if (h === null) return;
    host.rouse(h);
    h = host.islandOfMember(pilot.vesselId);
    if (h === null) return;
    const { island } = h;
    if (!changed && !flight.answered && island.tick < run.dueTick!) return;
    const seat = island.seatOf(record.id);
    const vessel = island.member(pilot.vesselId)?.vessel;
    const env = island.environmentOf(pilot.vesselId);
    const profile = seat?.profile ? controlProfiles(defs).get(seat.profile.id) : undefined;
    if (!seat?.station || seat.part === null || seat.item === null || profile === undefined || !vessel || !env) return;
    const { station } = seat;
    const at = { key: { ...seat.part }, item: seat.item };
    if (run.engaged === 'due') {
      this.engage(run, h, at, profile, null, false);
      run.engaged = 'yes';
      run.dueTick = -Infinity;
      return;
    }
    if (station.goal !== record.id) {
      const sits = people.some((p) => island.seatOf(p.principal)?.station === station);
      if (sits) return this.hold(run, 'hand', YOURS);
      // (The craft came apart, and it sits at another station now.)
      run.engaged = 'due';
      return;
    }
    if (vessel.parts.length < run.parts) run.partedUntil = island.tick + ticksOf(PARTED_S);
    run.parts = vessel.parts.length;
    const look = { vessel, craft: vessel.crafts.findIndex((c) => c.craftId === record.craft), env, tick: island.tick, station, profile, ahead: secondsOf(u.tickOf(clock) - u.liveTick()) };
    const step = flight.step(look);
    run.dueTick = step.dueTick;
    if (step.plan !== null) this.say(record.owner, null, step.plan, run);
    if (step.write) {
      run.dirty = true;
      record.version++;
      this.ownerOf(record.owner).line++;
      this.note(run);
    }
    const stampTick = island.tick + (people.length > 0 ? STAMPED_AHEAD : 0);
    for (const word of step.inputs) host.input(record.id, { ...word, vesselId: pilot.vesselId, station: seat.number }, stampTick);
    if (step.moves) run.wait = null;
    if (step.end !== null) return this.stepped(run, step.end.kind, step.end.why);
    if (station.confirm !== step.confirm) this.engage(run, host.islandOfMember(pilot.vesselId) ?? h, at, profile, station, step.confirm);
    if (step.time !== null) this.wish(run, step.time, { pilot, clock, people, rec: found.rec, tick: island.tick });
  }

  private stepped(run: Run, end: 'done' | 'held' | 'failed', why: string | null): void {
    const { record } = run;
    if (end === 'held') return this.hold(run, 'hand', why ?? YOURS);
    if (end === 'failed') return this.end(run, 'failed', why ?? BROKEN.reason);
    if (record.task + 1 === record.tasks.length) return this.end(run, 'done', null);
    record.task++;
    record.leg = null;
    run.flight = null;
    record.state = 'waiting';
    this.takeUp(run);
  }

  /** Every lever of its station is the plan's, or (`now`) those that are now stay so. */
  private engage(run: Run, h: HostedIsland, at: { key: { craft: CraftId; part: string }; item: string }, profile: Profile, now: StationRuntime | null, confirm: boolean): void {
    const { u, host } = this.deps;
    const rec = u.islandRec(h.id);
    if (!rec) return;
    const { id } = run.record;
    const groups = profile.groups.reduce((bits, _, g) => (now === null || now.drivers[g] === 'plan' ? bits + 2 ** g : bits), 0);
    islandInput(u, rec, { ...stamp(rec, h.island.tick), accountId: id, kind: 'engage', key: at.key, item: at.item, goal: id, groups, confirm });
    host.settle();
  }

  // ---------------------------------------------------------------------------------------------- the clock

  private wish(run: Run, ask: TimeWish, at: { pilot: PilotRec; clock: ClockRec; people: PilotRec[]; rec: VesselRec; tick: number }): void {
    const { u, host, viewed } = this.deps;
    const { record } = run;
    const { clock, people, tick } = at;
    if (this.up < run.wishes || tick < run.partedUntil) return;
    run.wishes = this.up + WISHES_MS;
    const now = u.tickOf(clock);
    const request = (r: Parameters<Universe['timeRequest']>[2]) => {
      const answer = u.timeRequest(record.id, now, r);
      host.settle();
      return answer;
    };
    switch (ask.kind) {
      case 'park':
        return this.park(run, at);
      case 'home': {
        const answer = request({ kind: 'home' });
        if (answer.ok) run.wishes = this.up + (answer.proposalId === undefined ? WISHES_MS : ANSWER_MS);
        else {
          run.wishes = this.up + (answer.why === 'people' ? PEOPLE_MS : AGAIN_MS);
          const why = `Not home yet: ${answer.reason ?? 'it is tried again'}.`;
          if (record.reason !== why) this.deps.log('home-refused', { goal: record.id, craft: record.craft, why: answer.why ?? null, reason: answer.reason ?? null });
          this.because(run, why);
        }
        return;
      }
      case 'rate':
        request({ kind: 'setRate', warpIndex: Math.max(0, WARP_LEVELS.findLastIndex((x) => x <= ask.rate)) });
        return;
      case 'jump': {
        if (ask.tick <= now) return;
        const same = run.wait !== null && Math.abs(ask.tick - run.wait.tick) < ticksOf(SAME_WAIT_S);
        if (same) {
          // Whoever is aboard and slows the clock has their way for this wait; so has whoever was asked and did not agree.
          if (run.wait!.asked !== null && clock.rate <= 1 && !run.wait!.stopped && this.up - run.wait!.asked >= ANSWER_MS) {
            run.wait!.stopped = true;
            this.because(run, 'Nobody aboard agreed to skip ahead: time goes on at 1x.');
          }
          if (run.wait!.stopped || run.wait!.asked !== null || clock.stopAtTick === run.wait!.tick) return;
          if (people.some(hasHands)) {
            run.wait!.stopped = true;
            return;
          }
        }
        const jumps = people.length === 0 && !(clock.kind === 'private' && viewed(clock.id));
        let answer = jumps ? request({ kind: 'jumpToTick', tick: ask.tick }) : null;
        const { alternativeTick } = answer ?? {};
        if (answer?.ok === false && alternativeTick !== undefined && alternativeTick > now + ticksOf(SAME_WAIT_S)) answer = request({ kind: 'jumpToTick', tick: alternativeTick });
        if (answer?.ok) return;
        answer = request({ kind: 'warpTo', tick: ask.tick });
        if (answer.ok) run.wait = { tick: ask.tick, stopped: false, asked: answer.proposalId === undefined ? null : this.up };
      }
    }
  }

  /** What only waits on everybody's clock needs nobody at the controls: it is back before anything is to be done. */
  private park(run: Run, { people, rec, tick }: { people: PilotRec[]; rec: VesselRec; tick: number }): void {
    const { record, dueTick } = run;
    const wait = dueTick === null ? 0 : secondsOf(dueTick - tick);
    if (wait < PARK_S || people.length > 0 || rec.pad !== null || rec.integrated || rec.inContact) return;
    const goal: Goal = run.flight!.goal;
    record.tasks = record.tasks.map((task, i) => (i === record.task ? { ...task, goal } : task));
    this.leave(run);
    record.state = 'waiting';
    record.dueUpMs = this.up + (wait - BACK_S) * 1000;
    record.reason = waitsFor(record) ?? 'Waits for its time.';
    this.arm(run);
    this.touch(run);
  }

  // ---------------------------------------------------------------------------------------------- what the shard asks

  /** Goals that need passes now: nobody sleeps while there is one. */
  flying(): number {
    let n = 0;
    for (const { record, launch, asked, lacks } of this.going) {
      if (record.state === 'flying' || launch || asked !== null || (record.state === 'held' && record.heldBy === 'hand')) n++;
      else if (record.state === 'waiting' && !lacks && record.after.length === 0 && (record.dueUpMs === null || record.dueUpMs <= this.deps.u.up)) n++;
    }
    return n;
  }

  figures(): GoalFigures {
    const of = (state: GoalRecord['state']): number => [...this.going].filter((r) => r.record.state === state).length;
    const active = [...this.going].filter((r) => r.flight !== null || r.launch).length;
    const longestTurnMs = Math.max(0, ...[...this.going].map((r) => (r.turnSince === null ? 0 : this.up - r.turnSince)));
    const mute = [...this.going].filter((r) => r.muteSince !== null && this.up - r.muteSince >= MUTE_MS).length;
    return { flying: of('flying'), waiting: of('waiting'), held: of('held'), faults: this.faults, passMs: this.lastMs, most: this.most(active), longestTurnMs, mute };
  }

  /** The goals of one owner, as they are told them. */
  goalsOf(owner: AccountId): readonly GoalRecord[] {
    return this.of(owner).map((r) => r.record);
  }
}

function newRun(record: GoalRecord): Run {
  return {
    record, flight: null, first: null, asked: null, turn: 0, over: null, was: null, way: null, dueTick: null, clock: null, manned: false, engaged: 'no', launch: false, timely: false, refused: null, lacks: false, keptOut: null, turnSince: null, muteSince: null, noted: '', loads: new Map(), again: 0, groundSince: null, faults: 0, faultUp: -Infinity,
    wishes: 0, partedUntil: -Infinity, parts: 0, wait: null, left: null, change: null, savedUp: -Infinity, dirty: false,
  };
}

/** With the place of the craft among those of its vessel. */
function indexed<T extends { vessel: CraftLook['vessel'] }>(at: T, craft: CraftId): T & { craft: number } {
  return { ...at, craft: Math.max(0, at.vessel.crafts.findIndex((c) => c.craftId === craft)) };
}
