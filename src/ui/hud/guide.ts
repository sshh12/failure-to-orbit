/**
 * The guide card at the lower left of the HUD: one instruction at a time with the key that does it, the flight's
 * stages, and in orbit a short menu of what to do next. Under it the autopilot's button. It draws a view it is given
 * (src/app/assist.ts decides what it says); nothing here reads the flight.
 */
import { AttrSlot, bar, el, hiddenFlag, hudButton, TextSlot } from './dom';

/** What to do with the keys of an instruction. */
export type GuideVerb = 'Press' | 'Hold' | 'Tap' | 'Pull' | 'Push' | 'Nudge' | 'Twist';

export interface GuideGoalStep {
  text: string;
  keys: readonly string[];
}

/** A next goal: a line of the menu, opened by a click to its steps. */
export interface GuideGoal {
  id: string;
  title: string;
  steps: readonly GuideGoalStep[];
}

export interface GuideCardView {
  tone: 'do' | 'wait' | 'warn' | 'done';
  heading: string;
  stages: readonly string[];
  /** Index into `stages` of the one under way. */
  stage: number;
  title: string;
  text: string;
  key: { verb: GuideVerb; caps: readonly string[] } | null;
  /** 0..1, or null for no bar. */
  progress: number | null;
  goals: readonly GuideGoal[];
  /** Offer the launch again under the text. */
  again?: boolean;
}

/** The autopilot's button: what it does now (`on`: it flies, and the button gives the ship back). */
export interface GuideAutopilotView {
  on: boolean;
  label: string;
  title: string;
}

export interface GuideCardOptions {
  /** Labels of the keys that open and close the card and work the autopilot; null = no key. */
  guideKey: string | null;
  autopilotKey: string | null;
  onDismiss(): void;
  onAutopilot(): void;
  /** Absent: the page has no second launch to offer. */
  onFlyAgain?(): void;
}

export interface GuideCard {
  readonly root: HTMLElement;
  /** What the card says; null hides it. */
  show(view: GuideCardView | null): void;
  /** The autopilot's button; null hides it. */
  autopilot(view: GuideAutopilotView | null): void;
}

const cap = (label: string): HTMLElement => el('span', 'kbd', [label]);

export function createGuideCard(o: GuideCardOptions): GuideCard {
  const heading = new TextSlot('');
  const title = new TextSlot('');
  const text = new TextSlot('');
  const dots = el('div', 'gdots');
  const keys = el('div', 'gkeys');
  const goals = el('div', 'ggoals');
  const again = hudButton([el('b', '', ['Fly again'])], 'gagain', 'The same ship, on the next free pad', () => o.onFlyAgain?.());
  const againShow = hiddenFlag(again);
  const progress = bar('gbar');
  const progressShow = hiddenFlag(progress.root);
  const keysShow = hiddenFlag(keys);
  const goalsShow = hiddenFlag(goals);
  const close = hudButton(['Hide', ...(o.guideKey ? [cap(o.guideKey)] : [])], 'gclose', 'Hide the guide; the same key brings it back', () => o.onDismiss());
  const card = el('div', 'panel gcard', [el('div', 'ghead', [el('span', 'gname', [heading.node]), close]), dots, el('div', 'gtitle', [title.node]), el('div', 'gtext', [text.node]), keys, again, progress.root, goals], { 'data-testid': 'guide', role: 'status', 'aria-live': 'polite' });
  const cardShow = hiddenFlag(card);
  const tone = new AttrSlot(card, 'data-tone');

  const pilotLabel = new TextSlot('');
  const pilot = hudButton([el('b', '', [pilotLabel.node]), ...(o.autopilotKey ? [cap(o.autopilotKey)] : [])], 'gpilot', '', () => o.onAutopilot());
  const pilotShow = hiddenFlag(pilot);
  const pilotOn = new AttrSlot(pilot, 'data-on');
  const pilotTitle = new AttrSlot(pilot, 'title');

  const root = el('div', 'guide', [card, pilot]);
  cardShow.set(false);
  pilotShow.set(false);

  /** The lists are built again only when what they say changes. */
  let dotsAre = '';
  let keysAre = '';
  let goalsAre = '';
  let openGoal: string | null = null;

  /** One goal that is open stands alone: its steps need the room of the others. */
  const drawGoals = (list: readonly GuideGoal[]): void => {
    if (!list.some((g) => g.id === openGoal)) openGoal = null;
    goals.replaceChildren(
      ...list.filter((g) => openGoal === null || g.id === openGoal).map((g) => {
        const open = openGoal === g.id;
        const toggle = hudButton([g.title, ...(open ? [el('span', 'gback', ['Back'])] : [])], 'ggoal', open ? 'Close' : 'How to do it', () => {
          openGoal = open ? null : g.id;
          drawGoals(list);
        });
        toggle.setAttribute('aria-expanded', String(open));
        return el('div', '', [toggle, ...(open ? [el('ol', '', g.steps.map((s) => el('li', '', [s.text, ...s.keys.map(cap)])))] : [])]);
      }),
    );
  };

  return {
    root,
    show(v) {
      cardShow.set(v !== null);
      if (!v) return;
      tone.set(v.tone);
      heading.set(v.heading);
      title.set(v.title);
      text.set(v.text);
      againShow.set(v.again === true && o.onFlyAgain !== undefined);
      progressShow.set(v.progress !== null);
      if (v.progress !== null) progress.fill.set(v.progress);
      const dotsKey = `${v.stages.join('|')}#${v.stage}`;
      if (dotsKey !== dotsAre) {
        dotsAre = dotsKey;
        dots.replaceChildren(...v.stages.map((name, i) => el('span', i < v.stage ? 'past' : i === v.stage ? 'now' : '', [], { title: name })));
      }
      const keysKey = v.key ? `${v.key.verb}|${v.key.caps.join('|')}` : '';
      keysShow.set(v.key !== null);
      if (keysKey !== keysAre) {
        keysAre = keysKey;
        keys.replaceChildren(...(v.key ? [el('span', '', [v.key.verb]), ...v.key.caps.map(cap)] : []));
      }
      const goalsKey = JSON.stringify(v.goals);
      goalsShow.set(v.goals.length > 0);
      if (goalsKey !== goalsAre) {
        goalsAre = goalsKey;
        drawGoals(v.goals);
      }
    },
    autopilot(v) {
      pilotShow.set(v !== null);
      if (!v) return;
      pilotOn.set(String(v.on));
      pilotLabel.set(v.label);
      pilotTitle.set(v.title);
    },
  };
}
