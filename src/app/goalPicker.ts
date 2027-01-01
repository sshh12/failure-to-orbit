/**
 * WHERE TO, AND WHO FLIES THERE. What the player may pick, the plan for what they picked with its odds, and the card of the step under way
 * while Auto flies it, while they are led along it, or once they have taken the ship. The goals themselves are the session's: this asks for
 * them in the words of the wire and shows what comes back, and never says that something flies before the session does.
 */
import type { ButtonAction, ControlInputs } from '@/core/contracts/controls';
import type { PartKey } from '@/core/contracts/ids';
import type { FlightPlan, Goal, GoalRecord, PlanAnswer } from '@/core/contracts/plan';
import { floorOf, lowOf } from '@/plan/body';
import { NO_RETURN } from '@/plan/flyer';
import { oddsText, span, speed } from '@/plan/say';
import { type Planner, practiceGoals } from '@/session/practiceGoal';
import { utOfTick } from '@/sim/clock';
import { formatDuration, type GuideAutopilotView, type GuideCardView } from '@/ui';
import { type AskView, createGoalPanel, createGuideMarks, createStepCard, type LegView, type StepAct, type StepView } from '@/ui/goal';
import { keysOfAct } from './assist';
import type { GameFrame, GameScene } from './gamePart';
import { goalText, onPicture, placeBelow, pointedAt, type Spot, spotUnder } from './goalTargets';
import { Guide } from './guide';
import { createPlanner } from './planner';

export interface GoalPicker {
  /** The one button of all this; null: nothing here could be flown. */
  readonly button: GuideAutopilotView | null;
  /** The list or a plan is on the page. */
  readonly open: boolean;
  /** Auto was pressed, and the way is still being worked out. */
  readonly busy: boolean;
  /** The guide's card while the player is led; null while Auto flies; undefined: neither. */
  readonly card: GuideCardView | null | undefined;
  readonly onControlTick: (() => void) | undefined;
  /** `byKey`: the keys go into what it opens. */
  press(byKey?: boolean): void;
  /** Where the lever belongs while the player is led, 0..1; null: it may stand as it does. */
  readonly lever: number | null;
  /** The docking port the card says to open now. */
  readonly port: PartKey | null;
  /** The guide's card is put away: its lead ends. */
  putAway(): void;
  /** Another pilot has taken the ship: nothing is flown or shown any more. */
  giveWay(): void;
  input(f: GameFrame): void;
  hands(controls: ControlInputs): ControlInputs;
  /** `here`: the flight on the page is the one the goals are of. */
  frame(f: GameFrame, here: boolean): void;
  stop(): void;
}

/** What was picked, and what came back. `answer` null: the way is still being worked out. */
interface Choice {
  goal: Goal;
  title: string;
  answer: PlanAnswer | null;
  /** Auto was pressed for something that hardly succeeds. */
  sure: boolean;
}

/** Frames between two looks at what there is to pick, and before a plan is made: "Working out the way" is on the glass by then. */
const LOOKS = 10;
const PAINTED = 2;
/** Below these odds Auto is pressed twice. */
const HARDLY = 0.05;
/** A second press counts for this long, and what was done stands this long, ms. */
const SURE_MS = 5000;
const DONE_MS = 12_000;
/** What still is a tap: px, ms; and how long the map waits for a second one. */
const TAP = { px: 12, ms: 500, second: 500 };
const BUZZ_MS = 60;
const WORKING = 'Working out the way';
/** Who presses the round button again this soon, ms, has pressed it once: it says something else by then. */
const HURRY_MS = 600;

const text = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** One press of a stepper, km: a tenth, in round numbers. */
function stepOf(km: number): number {
  const ten = 10 ** Math.floor(Math.log10(Math.max(10, km)));
  return km >= 5 * ten ? ten / 2 : ten / 10;
}

export function createGoalPicker(g: GameScene, planner?: Planner): GoalPicker | null {
  const { defs, canvas, uiRoot } = g.deps;
  const names = g.hud?.names ?? g.input.names;
  let frames = 0;
  let now = 0;

  // ---------------------------------------------------------------------------------------------- plans, one a frame
  let cmd = 0;
  const beside = planner === undefined ? createPlanner(defs) : null;
  const makes: Planner = (...ask) => {
    const answer = (planner ?? beside!.plan)(...ask);
    // (Two may come between two frames, and the session keeps the last one only.)
    const read = (): void => void setTimeout(settle);
    if (answer instanceof Promise) answer.then(read, read);
    return answer;
  };
  /** A plan that is only looked at is made once its card is on the glass, for it may take longer than a frame, and one after another. */
  let later = false;
  let looking = false;
  let queue: { cmd: number; at: number; run(): Promise<void> }[] = [];
  const waiting = new Map<number, (answer: PlanAnswer) => void>();
  const goals = practiceGoals(g.home, (...ask) => {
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
  if (goals === null) return null;
  const port = goals;

  let read: typeof port.plan = null;
  /** The plan that is flown, whose it is, and the leg of it. */
  let flown: { id: string; plan: FlightPlan; leg: number } | null = null;
  const settle = (): void => {
    const news = port.plan;
    if (news === null || news === read) return;
    read = news;
    if (news.goal !== null && news.answer.ok) flown = { id: news.goal, plan: news.answer.plan, leg: 0 };
    const take = news.cmdId === null ? undefined : waiting.get(news.cmdId);
    if (news.cmdId !== null) waiting.delete(news.cmdId);
    take?.(news.answer);
  };
  const ask = (what: Parameters<typeof port.ask>[0], take: (answer: PlanAnswer) => void): number => {
    const id = ++cmd;
    waiting.set(id, take);
    const said = port.ask(what, id);
    if (!said.ok) {
      waiting.delete(id);
      take({ ok: false, reason: said.reason ?? 'The ship does not take it.', missing: [], instead: null });
    }
    return id;
  };
  const preview = (goal: Goal, take: (answer: PlanAnswer) => void): number => {
    later = true;
    const id = ask({ kind: 'preview', enter: null, tasks: [{ craft: 'mine', goal }] }, take);
    later = false;
    return id;
  };
  const forget = (id: number | null): void => {
    if (id === null) return;
    waiting.delete(id);
    queue = queue.filter((x) => x.cmd !== id);
  };

  // ---------------------------------------------------------------------------------------------- what is open
  let open = false;
  let spot: Spot | null = null;
  let below: Spot | null = null;
  let choice: Choice | null = null;
  let asked: number | null = null;
  let guide: Guide | null = null;
  let guideAsks: number | null = null;
  let guideTitle = '';
  /** What Auto was pressed for while its way is being worked out, `again` for one it had before: the ship is still whose it was. */
  let wanted: { id: string; cmd: number; title: string; again: boolean } | null = null;
  /** Heights the player has set, km, by row. */
  const heights = new Map<string, number[]>();
  let rows = new Map<string, Goal>();
  let sheet: AskView | null = null;
  /** The record whose last word the player has read. */
  let readOf: string | null = null;
  let endedAt: number | null = null;
  /** The craft whose controls the player has. */
  let ship: string | null = null;
  let shows = true;

  const record = (): GoalRecord | null => port.goals[0] ?? null;
  const flies = (): boolean => record()?.state === 'flying';
  const buzz = (): void => void navigator.vibrate?.(BUZZ_MS);
  const words = (said: string): string => g.hud?.words(said) ?? said;

  const heightsOf = (row: string, goal: Goal): number[] => {
    if (goal.kind !== 'orbit') return [];
    const own = heights.get(row) ?? [Math.round(goal.pe / 1000), Math.round(goal.ap / 1000)];
    heights.set(row, own);
    return own;
  };
  const goalOf = (row: string): Goal | null => {
    const goal = rows.get(row);
    if (goal === undefined) return null;
    const [pe, ap] = heightsOf(row, goal);
    return goal.kind === 'orbit' ? { ...goal, pe: pe! * 1000, ap: ap! * 1000 } : goal;
  };

  const look = (): void => {
    const s = g.snapshot();
    rows = new Map();
    below = placeBelow(s, defs, g.terrain, below);
    const groups = pointedAt(s, defs, g.terrain, spot, below).map((p) => ({
      id: p.id,
      title: p.title,
      detail: p.detail,
      rows: port.offers(p.target).map(({ goal, label, blocked }) => {
        const id = `${p.id} ${goal.kind}`;
        rows.set(id, goal);
        return { id, label, blocked, heights: blocked === null ? [...heightsOf(id, goal)] : [] };
      }),
    }));
    const seated = groups.some((x) => x.rows.length > 0);
    sheet = { kind: 'sheet', groups: groups.filter((x) => x.rows.length > 0), hint: seated ? 'Or tap the ground, here or on the map, to go to that place.' : 'You sit at no controls.' };
  };
  const planView = ({ title, answer, sure }: Choice): AskView => {
    const asked = wanted !== null;
    if (answer === null) return { kind: 'plan', state: 'working', title, lead: WORKING, legs: [], lines: [], instead: null, sure: false, asked };
    if (!answer.ok) {
      const { reason, missing, instead } = answer;
      return { kind: 'plan', state: 'refused', title, lead: words(`Not possible. ${reason}`), legs: [], lines: missing.filter((x) => x !== reason).map(words), instead: instead && goalText(instead, g.snapshot(), defs), sure: false, asked };
    }
    const { plan } = answer;
    const { dv, reserve, time } = plan.total;
    const uses = dv > 0 ? [`Uses ${speed(dv)} of ${speed(dv + reserve)}, there in ${span(time)}.`] : time > 0 ? [`There in ${span(time)}.`] : [];
    return { kind: 'plan', state: 'ready', title, lead: asked ? WORKING : `${text(oddsText(plan.odds))}.`, legs: legsOf(plan, -1), lines: [...uses, ...plan.warnings, ...(sure && !asked ? ['This will hardly go well. Press again if you mean it.'] : [])].map(words), instead: null, sure, asked };
  };
  const draw = (): void => {
    if (open && choice === null && (sheet === null || frames % LOOKS === 0)) look();
    panel.show(!open || !shows ? null : choice === null ? sheet : planView(choice));
    const camera = g.view?.camera;
    panel.flag(open && shows && spot !== null && camera ? onPicture(g.snapshot(), defs, g.terrain, camera, spot, canvas.clientWidth, canvas.clientHeight) : null);
  };

  /** The player means something else now: Auto does not come for the ship when the way is found after all. */
  const callOff = (): void => {
    if (wanted === null) return;
    const { id, cmd: of, again } = wanted;
    wanted = null;
    forget(of);
    port.ask({ kind: again ? 'hold' : 'cancel', id });
  };
  const pick = (goal: Goal): void => {
    // (Looked for already.)
    if (asked !== null && choice?.goal === goal) return;
    callOff();
    forget(asked);
    const mine: Choice = { goal, title: goalText(goal, g.snapshot(), defs), answer: null, sure: false };
    choice = mine;
    open = true;
    asked = preview(goal, (answer) => {
      mine.answer = answer;
      asked = null;
    });
    draw();
  };
  const show = (to: boolean): void => {
    callOff();
    open = to;
    forget(asked);
    asked = choice = sheet = null;
    if (!to) spot = null;
    draw();
  };
  const back = (): void => {
    const at = spot;
    show(true);
    spot = at;
    draw();
  };

  const endGuide = (): void => {
    forget(guideAsks);
    guide = guideAsks = null;
  };
  const lead = (goal: Goal): void => {
    alone();
    endGuide();
    const by: Guide = new Guide({
      goal,
      look: () => port.look(),
      plan: (to, take) => {
        forget(guideAsks);
        guideAsks = preview(to, (answer) => {
          guideAsks = null;
          if (guide === by) take(answer);
        });
      },
      keyOf: (act) => keysOfAct(names, act),
      buttonOf: (action) => {
        const cap = names.key(action);
        return cap === null ? null : { verb: 'Press', caps: [cap] };
      },
      pushOf: (axis, way) => {
        const cap = names.axis(axis, way);
        return cap === null ? null : { verb: 'Hold', caps: [cap] };
      },
    });
    guide = by;
    guideTitle = goalText(goal, g.snapshot(), defs);
    readOf = record()?.id ?? null;
    show(false);
  };

  // ---------------------------------------------------------------------------------------------- who flies
  /** The lever of the page while a goal flies: where it stands for the ship, and where it was put to show the throttle; null: it is the player's. */
  let sent = 0;
  let put: number | null = null;
  let warnedAt = -Infinity;
  /** A hand is moving the lever: one touch, from when it starts to move until it has rested. */
  let touching = false;

  /** The pilot that a launch from the menu may have brought along steps aside for a goal. */
  const alone = (): void => {
    const assist = g.embodiment?.assist;
    if (!flies() && assist?.autopilot?.on === true) assist.toggleAutopilot();
  };
  /** Auto was pressed. Until its answer is here another press changes nothing: it would only begin to work out the same way again. */
  const want = (title: string, id: string, again: boolean, what: Parameters<typeof port.ask>[0], take: (answer: PlanAnswer) => void): void => {
    if (wanted !== null) return;
    const mine = (wanted = { id, cmd: cmd + 1, title, again });
    ask(what, (answer) => {
      if (wanted === mine) wanted = null;
      take(answer);
    });
    if (waiting.has(mine.cmd)) settle();
  };
  const fly = (goal: Goal): void => {
    alone();
    const title = goalText(goal, g.snapshot(), defs);
    const id = `auto-${cmd + 1}`;
    want(title, id, false, { kind: 'set', id, enter: null, tasks: [{ craft: 'mine', goal }], after: [], coast: 'soon' }, (answer) => {
      if (answer.ok) {
        endGuide();
        show(false);
        return;
      }
      readOf = record()?.id ?? null;
      choice = { goal, title, answer, sure: false };
      open = true;
      draw();
    });
    draw();
  };
  const takeOver = (): boolean => {
    const at = record();
    if (at === null || at.state !== 'flying') return false;
    if (at.leg !== null && NO_RETURN.has(at.leg.kind) && now - warnedAt > SURE_MS) {
      warnedAt = now;
      g.notify('Press again to take over.', 'caution');
      buzz();
      return false;
    }
    port.ask({ kind: 'hold', id: at.id });
    return true;
  };
  const resume = ({ id, tasks, task }: GoalRecord): void => {
    readOf = null;
    want(goalText(tasks[task]!.goal, g.snapshot(), defs), id, true, { kind: 'resume', id }, (answer) => {
      if (!answer.ok) g.notify(answer.reason, 'caution');
    });
  };

  /** What stands on the step card: the goal under way, or the last word of one that is over, until it was read. */
  const current = (): GoalRecord | null => {
    const at = record();
    return at !== null && at.craft === ship && at.id !== readOf && at.state !== 'waiting' ? at : null;
  };
  let pressedAt = -Infinity;
  const press = (byKey = false): void => {
    if (now - pressedAt < HURRY_MS) return;
    pressedAt = now;
    const at = current();
    if (flies()) {
      // (Where it only asked whether that is meant, the next press is the answer.)
      if (!takeOver()) pressedAt = -Infinity;
    } else if (wanted !== null) return;
    else if (guide !== null) fly(guide.goal);
    else if (!open && at?.state === 'held') resume(at);
    else show(!open);
    if (byKey && open) panel.focus();
  };
  const act = (what: StepAct): void => {
    const at = current();
    if (what === 'takeOver') takeOver();
    else if (what === 'never') callOff();
    else if (what === 'skip' && guide !== null && guide.skip !== null) g.sim.commands.warpTo?.(guide.skip);
    else if (what === 'auto' && guide === null && at?.state === 'failed') pick(at.tasks[at.task]!.goal);
    // (The card takes the ship back also while the list is open, which the round button only shuts.)
    else if (what === 'auto' && guide === null && at?.state === 'held') {
      show(false);
      resume(at);
    } else if (what === 'auto') press();
    else {
      if (guide !== null) endGuide();
      else if (at !== null) {
        if (at.state === 'held') port.ask({ kind: 'cancel', id: at.id });
        readOf = at.id;
      }
      if (what === 'other') show(true);
    }
  };

  // ---------------------------------------------------------------------------------------------- what is shown
  const panel = createGoalPanel({
    onPick: (row) => {
      const goal = goalOf(row);
      if (goal !== null) pick(goal);
    },
    onHeight(row, which, to) {
      const goal = rows.get(row);
      const at = heights.get(row);
      const body = goal?.kind === 'orbit' ? defs.bodies[goal.body] : undefined;
      if (at === undefined || body === undefined) return;
      const least = Math.ceil(floorOf(body) / 1000);
      const most = Math.floor(body.radius / 10);
      const from = at[which]!;
      const km = Math.min(most, Math.max(least, Math.round('km' in to ? to.km : from + to.step * stepOf(to.step < 0 ? from - 1 : from))));
      at[which] = km;
      // (The lowest point is never above the highest: the other one goes along.)
      at[1 - which] = which === 0 ? Math.max(km, at[1]!) : Math.min(km, at[0]!);
      sheet = null;
      draw();
    },
    onAuto() {
      if (choice?.answer?.ok !== true) return;
      if (choice.answer.plan.odds.p < HARDLY && !choice.sure) {
        choice.sure = true;
        draw();
      } else fly(choice.goal);
    },
    onGuide: () => choice !== null && lead(choice.goal),
    onInstead: () => choice?.answer?.ok === false && choice.answer.instead !== null && pick(choice.answer.instead),
    onBack: back,
    onClose: () => show(false),
  });
  uiRoot.append(panel.root);
  const step = createStepCard(act);
  g.hud?.card(step.root);
  const marks = g.hud ? createGuideMarks(g.hud.hud.root) : null;

  const stepView = (): StepView | null => {
    const v = goalView();
    if (wanted === null || open) return v;
    return { tone: 'yours', mode: 'YOU', title: wanted.title, now: WORKING, left: null, next: null, note: null, legs: [], acts: ['never'] };
  };
  const goalView = (): StepView | null => {
    const s = g.snapshot();
    const leftTo = (endsAt: number | null | undefined): string | null => {
      const left = endsAt == null ? 0 : utOfTick(endsAt) - s.simUt;
      return left > 0 ? formatDuration(left) : null;
    };
    if (guide !== null) {
      const { plan, leg, over, skip } = guide;
      const at = plan === null ? -1 : Math.max(0, plan.legs.findIndex((l) => l.kind === leg?.kind));
      const acts: StepAct[] = [...(skip === null || over ? [] : (['skip'] as const)), ...(over?.kind === 'done' ? (['drop'] as const) : (['auto', 'alone'] as const))];
      return { tone: 'led', mode: 'GUIDE', title: guideTitle, now: guideTitle, left: over ? null : leftTo(leg?.endsAt), next: plan?.legs[at + 1]?.say.next ?? null, note: null, legs: plan ? legsOf(plan, over?.kind === 'done' ? plan.legs.length : at) : [], acts };
    }
    const at = current();
    if (at === null) return null;
    const title = goalText(at.tasks[at.task]!.goal, s, defs);
    const plan = flown?.id === at.id ? flown.plan : null;
    switch (at.state) {
      case 'flying':
        return { tone: 'flies', mode: 'AUTO', title, now: words(at.leg?.say ?? WORKING), left: leftTo(at.leg?.endsAt), next: plan?.legs[flown!.leg + 1]?.say.next ?? null, note: at.reason && words(at.reason), legs: plan ? legsOf(plan, flown!.leg) : [], acts: ['takeOver'] };
      case 'held':
        return { tone: 'yours', mode: 'YOU', title, now: title, left: null, next: null, note: at.reason && words(at.reason), legs: [], acts: ['auto', 'other', 'drop'] };
      case 'done':
        return { tone: 'done', mode: 'DONE', title, now: title, left: null, next: null, note: null, legs: [], acts: ['other', 'drop'] };
      case 'failed':
        return { tone: 'failed', mode: 'STOPPED', title, now: at.reason === null ? title : words(at.reason), left: null, next: null, note: null, legs: [], acts: ['auto', 'other', 'drop'] };
      case 'waiting':
        return null;
    }
  };

  // ---------------------------------------------------------------------------------------------- the pointer
  let down: { x: number; y: number; at: number } | null = null;
  /** A tap on the ground: of this frame, or on the map one that may still become a double one. */
  let tapped: { spot: Spot; at: number } | null = null;
  const point = (f: GameFrame): void => {
    const { pointer } = f.input;
    const camera = g.view?.camera;
    if (pointer.pressed) down = pointer.overUi ? null : { x: pointer.x, y: pointer.y, at: now };
    if (pointer.released && down !== null && camera && !camera.insideVesselId) {
      const tap = Math.hypot(pointer.x - down.x, pointer.y - down.y) < TAP.px && now - down.at < TAP.ms;
      const at = tap && (open || camera.kind === 'map') ? spotUnder(g.snapshot(), defs, camera, pointer.x, pointer.y, canvas.clientWidth, canvas.clientHeight) : null;
      down = null;
      if (at !== null && (open || !flies())) tapped = { spot: at, at: now };
    }
    // (Last: the second click is let go and is a double one in the same frame.)
    if (pointer.doubleClick) tapped = null;
  };
  /** Once the map has had its look at the frame's pointer. */
  const landed = (): void => {
    if (tapped === null) return;
    // (What is drawn over the ground was meant, not the ground.)
    if (g.embodiment?.pointed.took) tapped = null;
    else if (open || now - tapped.at > TAP.second) {
      aim(tapped.spot);
      tapped = null;
    }
  };
  const aim = (at: Spot): void => {
    show(true);
    spot = at;
    look();
    draw();
  };

  return {
    get button() {
      if (g.snapshot().activeVesselId === null) return null;
      if (flies()) return { on: true, label: 'Take over', title: 'Auto flies: take the ship back' };
      if (wanted !== null) return { on: false, label: WORKING, title: 'Auto takes the ship once it has found one' };
      return { on: false, label: 'Auto', title: guide ? 'Auto flies on from here' : 'Say where to go, and Auto flies there' };
    },
    get open() {
      return open;
    },
    get busy() {
      return wanted !== null;
    },
    get card() {
      return flies() ? null : guide?.card ?? undefined;
    },
    get onControlTick() {
      if (flies()) return () => port.tick();
      return guide === null ? undefined : () => guide?.tick();
    },
    get lever() {
      return guide?.lever ?? null;
    },
    get port() {
      return flies() ? null : (guide?.port ?? null);
    },
    press,
    putAway: endGuide,
    giveWay() {
      endGuide();
      const at = record();
      if (at !== null) port.ask({ kind: 'cancel', id: at.id });
      show(false);
    },
    input(f) {
      now = f.now;
      settle();
      if (f.inMenu || f.held) return;
      if (open && f.input.pressed.has('flightMenu')) {
        // (A key that shuts what is open; on the glass it is the menu's own button.)
        if (g.hud?.hud.phone.boxes) show(false);
        else {
          f.input = { ...f.input, pressed: new Set<ButtonAction>([...f.input.pressed].filter((a) => a !== 'flightMenu')) };
          if (choice === null) show(false);
          else back();
        }
      }
      point(f);
    },
    hands(controls) {
      if (!flies()) {
        // (A key that is down already when Auto begins was not meant for it.)
        touching = true;
        sent = controls.throttle;
        return controls;
      }
      const touched = touching;
      if (put !== null) touching = controls.throttle !== put;
      if (touching && !touched && takeOver()) {
        put = null;
        sent = controls.throttle;
        return controls;
      }
      // (The lever goes along with the plan's; the ship is told where the player left it, or it would take that for a hand.)
      put = g.snapshot().appliedControls.throttle;
      g.embodiment?.controller.setThrottle(put);
      return { ...controls, throttle: sent };
    },
    frame(f, here) {
      frames++;
      now = f.now;
      shows = here && !f.menuCamera && !(g.menu?.flightMenuOpen ?? false);
      const s = g.snapshot();
      const mine = here ? (s.vessels.find((v) => v.id === s.activeVesselId)?.helm.craftId ?? null) : null;
      if (mine !== ship) {
        // Another craft, or none: what was pointed at and who was led are of the last one.
        if (ship !== null) {
          show(false);
          endGuide();
        }
        ship = mine;
        heights.clear();
      }
      settle();
      landed();
      const was = put;
      if (was !== null && !flies()) {
        put = null;
        // What the plan let go of stands as it left it, and the player's lever with it.
        g.embodiment?.controller.setThrottle(s.appliedControls.throttle);
        if (record()?.state === 'held') buzz();
      }
      const at = record();
      if (at?.state === 'flying' && flown?.id === at.id && at.leg !== null) {
        const next = flown.plan.legs.findIndex((l, i) => i >= flown!.leg && l.kind === at.leg!.kind);
        if (next >= 0) flown.leg = next;
      }
      if (at?.state !== 'done') endedAt = null;
      else if ((endedAt ??= now) + DONE_MS < now) readOf = at.id;
      guide?.look(s);
      draw();
      step.show(shows ? stepView() : null);
      marks?.show(shows && guide !== null ? { nose: guide.nose, lever: guide.lever } : null);
      if (!looking && wanted === null && queue[0] && frames - queue[0].at >= PAINTED) {
        looking = true;
        void queue.shift()!.run().finally(() => (looking = false));
      }
    },
    stop() {
      beside?.stop();
      panel.dispose();
      step.root.remove();
    },
  };
}

/** `now`: index of the leg under way; -1: none is flown yet. */
function legsOf(plan: FlightPlan, now: number): LegView[] {
  return plan.legs.map(({ need, say }, i) => ({
    say: say.next,
    detail: [...(need.dv.mean >= 1 ? [speed(need.dv.mean)] : []), ...(need.time >= 1 && !say.next.includes(span(need.time)) ? [span(need.time)] : [])].join(', '),
    state: now < 0 || i > now ? 'next' : i < now ? 'past' : 'now',
  }));
}
