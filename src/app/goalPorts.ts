/**
 * WHO KEEPS THE GOALS OF A FLIGHT. In practice the page's own session flies them, and a page that is shut has none. In the shared universe
 * the server does, also while nobody looks: the page asks and is told. What picks and shows them (goalPicker.ts) asks both the same way.
 */
import type { CraftId, GoalId } from '@/core/contracts/ids';
import type { Capabilities, FlightPlan, Goal, GoalRecord, PlanAnswer } from '@/core/contracts/plan';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { GoalMessage } from '@/core/contracts/wire';
import { type FlyerView, linkedPort, stateOf } from '@/plan/flyer';
import { type Offer, offersFor, type Target } from '@/plan/offers';
import { isGivenUp } from '@/plan/say';
import { capabilitiesOf } from '@/plan/state';
import { type Planner, practiceGoals } from '@/session/practiceGoal';
import type { GameScene } from './gamePart';
import { createPlanner } from './planner';
import type { UniverseLink } from './universeLink';

/** `open`: nothing speaks against the way itself; it was given up, or nobody could be asked, and may be asked for again. */
export type NoWay = Extract<PlanAnswer, { ok: false }> & { open: boolean };
export type Way = Extract<PlanAnswer, { ok: true }> | NoWay;
/** Takes back what was asked for: whoever flies the ship flies on. */
export type TakeBack = () => void;

export interface GoalPort {
  /** The craft whose controls the player has; null: none. */
  ship(s: SimSnapshot): CraftId | null;
  /** What that craft is at, or was last. */
  of(ship: CraftId | null): GoalRecord | null;
  /** The way a goal is flown by, if it has been told. */
  plan(goal: GoalId): FlightPlan | null;
  offers(target: Target): Offer[];
  /** What a way there would be like. Nothing is flown by it. */
  look(goal: Goal, take: (way: Way) => void): TakeBack;
  /** The ship goes there as soon as there is a way: `done` with null then, else with why there is none. */
  set(goal: Goal, done: (no: NoWay | null) => void): TakeBack;
  /** The goal takes the ship again. */
  resume(goal: GoalId, done: (no: NoWay | null) => void): TakeBack;
  hold(goal: GoalId): void;
  /** Called off, or put away when it is over. */
  cancel(goal: GoalId): void;
  /** What has come since the last time is handed on. */
  settle(): void;
  /** Once a frame. `free`: the player waits for no way, and one that is only looked at may take the frame. */
  frame(free: boolean): void;
  /** Before each control tick while a goal flies here; null: it is flown elsewhere. */
  readonly tick: (() => void) | null;
  /** What a pilot with every lever of the ship would see, for who is shown the way; null: there is no such help here. */
  readonly view: (() => FlyerView | null) | null;
  /** Every goal of the player, whatever ship it is of, and what the clock of its times says now, ms; null: there are none beside that of the ship. */
  readonly all: { goals(): readonly GoalRecord[]; upNow(): number | null } | null;
  stop(): void;
}

const noWay = (reason: string, open: boolean): NoWay => ({ ok: false, reason, missing: [], instead: null, open });
const wayOf = (answer: PlanAnswer): Way => (answer.ok ? answer : { ...answer, open: isGivenUp(answer.reason) });
export const isOver = ({ state }: GoalRecord): boolean => state === 'done' || state === 'failed';

/** Frames before a way that is only looked at is worked out here: that it is being done is on the glass by then. */
const PAINTED = 2;

/** The goals of the page's own session; null: it has none. */
export function practicePort(g: GameScene, planner?: Planner): GoalPort | null {
  const beside = planner === undefined ? createPlanner(g.deps.defs) : null;
  const makes: Planner = (...ask) => {
    const answer = (planner ?? beside!.plan)(...ask);
    // (Two may come between two frames, and the session keeps the last one only.)
    const read = (): void => void setTimeout(settle);
    if (answer instanceof Promise) answer.then(read, read);
    return answer;
  };
  let cmd = 0;
  /** A plan that is only looked at is made once its card is on the glass, for it may take longer than a frame, and one after another. */
  let later = false;
  let looking = false;
  let frames = 0;
  let queue: { cmd: number; at: number; run(): Promise<void> }[] = [];
  const waiting = new Map<number, (answer: PlanAnswer) => void>();
  const made = practiceGoals(g.home, (...ask) => {
    if (!later) return makes(...ask);
    return new Promise((resolve, reject) => {
      const run = async (): Promise<void> => {
        try {
          resolve(await makes(...ask));
        } catch (e) {
          reject(e as Error);
        }
      };
      queue.push({ cmd, at: frames, run });
    });
  });
  if (made === null) return null;
  const goals = made;

  let read: typeof goals.plan = null;
  let flown: { goal: GoalId; plan: FlightPlan } | null = null;
  function settle(): void {
    const news = goals.plan;
    if (news === null || news === read) return;
    read = news;
    if (news.goal !== null && news.answer.ok) flown = { goal: news.goal, plan: news.answer.plan };
    const take = news.cmdId === null ? undefined : waiting.get(news.cmdId);
    if (news.cmdId !== null) waiting.delete(news.cmdId);
    take?.(news.answer);
  }
  const ask = (what: GoalMessage['ask'], take: (way: Way) => void): number => {
    const id = ++cmd;
    waiting.set(id, (answer) => take(wayOf(answer)));
    const said = goals.ask(what, id);
    if (said.ok) settle();
    else if (waiting.delete(id)) take(noWay(said.reason ?? 'The ship does not take it.', false));
    return id;
  };
  const forget = (id: number): void => {
    waiting.delete(id);
    queue = queue.filter((x) => x.cmd !== id);
  };
  const flies = (what: GoalMessage['ask'], done: (no: NoWay | null) => void, back: GoalMessage['ask']): TakeBack => {
    const id = ask(what, (way) => done(way.ok ? null : way));
    return () => {
      forget(id);
      goals.ask(back);
    };
  };
  return {
    ship: (s) => s.vessels.find((v) => v.id === s.activeVesselId)?.helm.craftId ?? null,
    of: () => goals.goals[0] ?? null,
    plan: (goal) => (flown?.goal === goal ? flown.plan : null),
    offers: (target) => goals.offers(target),
    look(goal, take) {
      later = true;
      const id = ask({ kind: 'preview', enter: null, tasks: [{ craft: 'mine', goal }] }, take);
      later = false;
      return () => forget(id);
    },
    set(goal, done) {
      const id = `auto-${cmd + 1}`;
      return flies({ kind: 'set', id, enter: null, tasks: [{ craft: 'mine', goal }], after: [], coast: 'soon' }, done, { kind: 'cancel', id });
    },
    resume: (id, done) => flies({ kind: 'resume', id }, done, { kind: 'hold', id }),
    hold: (id) => void goals.ask({ kind: 'hold', id }),
    cancel: (id) => void goals.ask({ kind: 'cancel', id }),
    settle,
    frame(free) {
      frames++;
      settle();
      if (looking || !free || !queue[0] || frames - queue[0].at < PAINTED) return;
      looking = true;
      void queue.shift()!.run().finally(() => (looking = false));
    },
    tick: () => goals.tick(),
    view: () => goals.look(),
    all: null,
    stop: () => beside?.stop(),
  };
}

/** Somebody waits for an answer, until they have it or want it no more. */
interface Wish {
  waits: boolean;
}

const LOST = noWay('The link to the server was lost. Ask again.', true);
/** What is over is of the ship on the page for this long, ms; after that it is in the list alone. */
const FRESH_MS = 600_000;
/** What a craft with several goals is at: the one that flies it, then the one its pilot has in hand, then what comes. */
const FIRST: readonly GoalRecord['state'][] = ['flying', 'held', 'waiting'];

/** The goals the server keeps for the player. */
export function serverPort(g: GameScene, link: Pick<UniverseLink, 'orders' | 'aboard'>): GoalPort {
  const { orders } = link;
  const { defs } = g.deps;
  const goals = (): readonly GoalRecord[] => orders.goals.get();
  const atWork = (ship: CraftId | null): GoalRecord | null =>
    goals().filter((r) => r.craft !== null && r.craft === ship && !isOver(r)).sort((a, b) => FIRST.indexOf(a.state) - FIRST.indexOf(b.state) || b.at - a.at)[0] ?? null;
  /** Ships whose goal was taken back before the server had said how it calls it, with the goals it knew by then: what comes beside those is called off. */
  let unwanted: { ship: CraftId | null; known: ReadonlySet<GoalId> }[] = [];
  /** Goals that are to take their ship again, and no word of it yet. */
  let resumed: { goal: GoalId; wish: Wish; done(no: null): void }[] = [];
  let mine: { vessel: string; craft: CraftId } | null = null;
  let caps: { of: string; are: Capabilities } | null = null;

  const tell = (kind: 'resume' | 'hold' | 'cancel', id: GoalId): void => {
    const no = (reason: string): void => g.notify(reason, 'caution');
    void orders.goal({ kind, id }).then(({ ok, reason }) => void (!ok && no(reason ?? 'The server does not take it.')), () => no(LOST.reason));
  };
  const ask = (what: GoalMessage['ask'], take: (way: Way) => void, late?: (way: Way, goal: GoalId | null) => void): Wish => {
    const wish: Wish = { waits: true };
    let over = false;
    const end = (way: Way, goal: GoalId | null = null): void => {
      if (over) return;
      over = true;
      if (wish.waits) {
        wish.waits = false;
        take(way);
      } else late?.(way, goal);
    };
    void orders.goal(what, (answer, goal) => end(answer === null ? LOST : wayOf(answer), goal)).then(({ ok, reason }) => void (!ok && end(noWay(reason ?? LOST.reason, true))), () => end(LOST));
    return wish;
  };
  const shipOf = (s: SimSnapshot): CraftId | null => {
    const { activeVesselId } = s;
    const at = link.aboard();
    if (at !== null) mine = { vessel: at.vessel.id, craft: at.craft };
    return activeVesselId === mine?.vessel ? (mine?.craft ?? null) : (s.vessels.find((v) => v.id === activeVesselId)?.helm.craftId ?? null);
  };

  return {
    ship: shipOf,
    of(ship) {
      const now = orders.upNow();
      const over = goals().filter((r) => r.craft !== null && r.craft === ship && isOver(r)).sort((a, b) => b.endsUpMs - a.endsUpMs)[0] ?? null;
      return atWork(ship) ?? (over !== null && now !== null && now - over.endsUpMs < FRESH_MS ? over : null);
    },
    plan: (goal) => orders.plans.get().get(goal) ?? null,
    offers(target) {
      const at = link.aboard();
      if (at === null) return [];
      const { vessel, craft, env, tick } = at;
      const index = vessel.crafts.findIndex((c) => c.craftId === craft);
      const { body, landed, loads, stages, dockedTo } = stateOf(vessel, env, tick, index);
      const of = `${vessel.id} ${index} ${vessel.parts.length} ${stages.length} ${dockedTo}`;
      if (caps?.of !== of) caps = { of, are: capabilitiesOf(defs, vessel, index) };
      const heldBy = target.kind === 'craft' && target.craft !== craft ? linkedPort(vessel, craft, { craft: target.craft, part: '' }) : null;
      return offersFor(target, { craft, body, landed, loads, heldBy, carries: loads[0] ?? null }, caps.are, defs.bodies);
    },
    look(goal, take) {
      const wish = ask({ kind: 'preview', enter: null, tasks: [{ craft: 'mine', goal }] }, take);
      return () => void (wish.waits = false);
    },
    set(goal, done) {
      const ship = shipOf(g.snapshot());
      const had = atWork(ship);
      const gone = { ship, known: new Set(goals().map((r) => r.id)) };
      const wish = ask({ kind: 'set', id: null, enter: null, tasks: [{ craft: 'mine', goal }], after: [], coast: 'soon' }, (way) => done(way.ok ? null : way), (way, id) => {
        if (way.ok && id !== null && unwanted.includes(gone)) tell('cancel', id);
        unwanted = unwanted.filter((x) => x !== gone);
      });
      return () => {
        if (!wish.waits) return;
        wish.waits = false;
        // (A ship that had a goal keeps it, as it was.)
        if (had === null) unwanted.push(gone);
        else tell(had.state === 'flying' ? 'resume' : 'hold', had.id);
      };
    },
    resume(id, done) {
      const wish = ask({ kind: 'resume', id }, (way) => done(way.ok ? null : way));
      resumed.push({ goal: id, wish, done });
      return () => {
        if (wish.waits) tell('hold', id);
        wish.waits = false;
      };
    },
    hold: (id) => tell('hold', id),
    cancel: (id) => tell('cancel', id),
    settle: () => undefined,
    frame() {
      // (One that waits goes on by itself, and is answered by no way.)
      for (const { goal, wish, done } of resumed) {
        if (!wish.waits || goals().find((r) => r.id === goal)?.state === 'held') continue;
        wish.waits = false;
        done(null);
      }
      resumed = resumed.filter(({ wish }) => wish.waits);
      unwanted = unwanted.filter(({ ship, known }) => {
        const came = goals().find((r) => r.craft === ship && !known.has(r.id) && !isOver(r));
        if (came) tell('cancel', came.id);
        return came === undefined;
      });
    },
    tick: null,
    view: null,
    all: { goals, upNow: () => orders.upNow() },
    stop: () => undefined,
  };
}
