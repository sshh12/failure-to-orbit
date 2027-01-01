/**
 * WHERE TO? The sheet of things to go for, and on the same panel the plan for the one that was chosen, with Auto under it. It draws the view
 * it is given and says what was pressed; it knows no flight and no planner.
 */
import { AttrSlot, el, hudButton, INTERACTIVE_ATTR, ownsWheel, TextSlot } from '../hud/dom';
import { goalForm } from './screen';
import { GOAL_CSS, GOAL_STYLE_ID } from './style';
import type { AskView, GoalView, GroupView, LegView, PlanView, RowView } from './view';

export interface GoalPanelOptions {
  /** A thing was chosen. */
  onPick(row: string): void;
  /** One of its heights is another number of km now, or a step more or less. */
  onHeight(row: string, which: number, to: { km: number } | { step: 1 | -1 }): void;
  onAuto(): void;
  onGuide(): void;
  onInstead(): void;
  /** The button of a goal in the list. */
  onGoal(id: string): void;
  /** Back from the plan to the things. */
  onBack(): void;
  onClose(): void;
}

export interface GoalPanel {
  readonly root: HTMLElement;
  show(view: AskView | null): void;
  /** Whoever opened it with a key goes on with the keys: they are the panel's until it shuts. */
  focus(): void;
  /** The place that was pointed at, on the picture in CSS px; null: none, or it cannot be seen. */
  flag(at: { x: number; y: number } | null): void;
  dispose(): void;
}

export const legList = (legs: readonly LegView[]): HTMLElement => el('ol', 'goal-legs', legs.map((l) => el('li', '', [el('b', '', [l.say]), el('span', '', [l.detail])], { 'data-state': l.state })));

export function addGoalStyles(): void {
  if (document.getElementById(GOAL_STYLE_ID)) return;
  const style = el('style', '', [GOAL_CSS]);
  style.id = GOAL_STYLE_ID;
  document.head.append(style);
}

/** A press takes no focus, as everywhere in the HUD, but the keys can walk to it. */
const button = (text: string, cls: string, title: string, press: () => void): HTMLButtonElement => {
  const b = hudButton([text], cls, title, press);
  b.setAttribute('tabindex', '0');
  return b;
};
const name = (cls: string, title: string, text: string, focus: string, press: () => void): HTMLButtonElement => {
  const b = button(text, cls, title, press);
  b.setAttribute('data-focus', focus);
  return b;
};

export function createGoalPanel(o: GoalPanelOptions): GoalPanel {
  addGoalStyles();
  const heading = new TextSlot('');
  const body = el('div', 'goal-body');
  const foot = el('div', 'goal-foot');
  const back = name('plain', 'Back to where to go', 'Back', 'goal-back', () => o.onBack());
  const close = name('plain', 'Close', 'Close', 'goal-close', () => o.onClose());
  const panel = el('div', 'goal-panel', [el('div', 'goal-head', [el('h2', '', [heading.node]), back, close]), body, foot], { [INTERACTIVE_ATTR]: '', 'data-testid': 'goal-panel', role: 'dialog', 'aria-label': 'Where to' });
  ownsWheel(panel);
  const flag = el('div', 'goal-flag');
  const root = el('div', 'goal', [flag, panel]);
  const kind = new AttrSlot(panel, 'data-kind');
  const state = new AttrSlot(panel, 'data-state');
  panel.hidden = flag.hidden = true;

  /** The page without the keys on the glass, which take height from it. */
  let whole = { width: 0, height: 0 };
  const fit = (): void => {
    const held = window.matchMedia?.('(pointer: coarse)').matches ?? false;
    const { innerWidth } = window;
    let { innerHeight } = window;
    // (Under the hand that types the sheet stays as it is; turned over, the page is as high as it was wide.)
    if (held && document.activeElement instanceof HTMLInputElement && panel.contains(document.activeElement)) innerHeight = Math.max(innerHeight, Math.abs(innerWidth - whole.width) <= Math.abs(innerWidth - whole.height) ? whole.height : whole.width);
    else whole = { width: innerWidth, height: innerHeight };
    root.toggleAttribute('data-held', held);
    root.setAttribute('data-form', goalForm({ innerWidth, innerHeight }, held));
  };
  fit();
  window.addEventListener('resize', fit);

  /** The body is built again only when its rows are others: a finger that is down on one finds it there when it lifts. */
  let built = '';
  let details = new Map<string, TextSlot>();
  /** The fields of the heights, each with the number it was last given, km. */
  let heights = new Map<string, { input: HTMLInputElement; km: number; take(): void }>();

  const heightOf = (row: RowView, which: number): HTMLElement => {
    const words = row.heights.length < 2 ? 'Height' : which === 0 ? 'Lowest' : 'Highest';
    const input = el('input', '', [], { type: 'text', inputmode: 'numeric', 'aria-label': `${words}, km`, autocomplete: 'off' });
    const field = {
      input,
      km: row.heights[which]!,
      take(): void {
        const km = input.value.trim() === '' ? NaN : Number(input.value.replace(',', '.'));
        if (Number.isFinite(km) && km !== field.km) o.onHeight(row.id, which, { km });
      },
    };
    input.addEventListener('change', field.take);
    input.addEventListener('focus', () => input.select?.());
    heights.set(`${row.id} ${which}`, field);
    const step = (way: 1 | -1): HTMLButtonElement => button(way > 0 ? '+' : '−', '', `${words} ${way > 0 ? 'up' : 'down'}`, () => o.onHeight(row.id, which, { step: way }));
    return el('div', 'goal-km', [step(-1), input, el('span', '', ['km']), step(1)], row.heights.length > 1 ? { 'data-name': words } : {});
  };
  const rowOf = (row: RowView): HTMLElement => {
    if (row.blocked !== null) return el('div', 'goal-row', [el('div', 'goal-no', [el('span', '', [row.label]), el('i', '', [row.blocked])])], { 'data-row': row.id, 'data-blocked': '' });
    const pick = name('pick', row.label, row.label, `goal-row ${row.id}`, () => o.onPick(row.id));
    return el('div', 'goal-row', [pick, ...(row.heights.length > 0 ? [el('div', 'goal-heights', row.heights.map((_, i) => heightOf(row, i)))] : [])], { 'data-row': row.id });
  };
  const groupOf = (g: GroupView): HTMLElement => {
    const detail = new TextSlot(g.detail);
    details.set(g.id, detail);
    return el('div', 'goal-group', [el('div', 'goal-name', [el('b', '', [g.title]), el('span', '', [detail.node])]), ...g.rows.map(rowOf)]);
  };
  const ACT: Readonly<Record<GoalView['act'], readonly [label: string, title: string]>> = {
    callOff: ['Call off', 'It is not flown any more'],
    sure: ['Sure?', 'Press again to call it off'],
    clear: ['Clear', 'Take it off the list'],
  };
  const goalOf = ({ id, title, detail, act }: GoalView): HTMLElement => {
    const says = new TextSlot(detail);
    details.set(`goal ${id}`, says);
    const [label, hint] = ACT[act];
    return el('div', 'goal-row goal-given', [el('div', 'goal-says', [el('b', '', [title]), el('span', '', [says.node])]), name('', `${title}: ${hint}`, label, `goal-given ${id}`, () => o.onGoal(id))], { 'data-row': id });
  };
  const listOf = (goals: readonly GoalView[]): HTMLElement[] => (goals.length === 0 ? [] : [el('div', 'goal-group', [el('div', 'goal-name', [el('b', '', ['Your goals'])]), ...goals.map(goalOf)], { 'data-testid': 'goal-list' })]);
  const planOf = (v: PlanView): (Node | string)[] => [
    el('p', 'goal-lead', [v.lead], { role: 'status' }),
    ...(v.legs.length > 0 ? [legList(v.legs)] : []),
    ...(v.lines.length > 0 ? [el('div', 'goal-lines', v.lines.map((line) => el('p', '', [line])))] : []),
  ];
  const planFoot = (v: PlanView): HTMLElement[] => {
    if (v.state === 'ready') {
      const auto = name('main', 'Auto flies it', v.sure ? 'Auto, all the same' : 'Auto', 'goal-auto', () => o.onAuto());
      // (To be shown the way instead is still to be had.)
      if (v.asked) auto.setAttribute('aria-disabled', 'true');
      return v.guide ? [auto, name('', 'You fly it, and are shown how', 'Guide me', 'goal-guide', () => o.onGuide())] : [auto];
    }
    return v.instead === null ? [] : [name('main', 'See the plan for that', v.instead, 'goal-instead', () => o.onInstead())];
  };

  /** What had the focus when the keys came here. */
  let before: Element | null = null;
  const focused = (): HTMLElement | null => (panel.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null);
  /** The keys go to what is most likely meant next: the same thing again, else what the panel is about. */
  const land = (last: string | null): void => {
    const same = last === null ? undefined : [...body.querySelectorAll<HTMLElement>('[data-focus]')].find((b) => b.getAttribute('data-focus') === last);
    const next = same ?? foot.querySelector<HTMLElement>('button.main') ?? body.querySelector<HTMLElement>('button.pick');
    // (The panel itself takes the focus only here, while a plan is made: a click on it leaves the keys with the ship.)
    if (!next) panel.setAttribute('tabindex', '-1');
    (next ?? panel).focus();
  };
  panel.addEventListener('blur', () => panel.removeAttribute('tabindex'));
  /** A number that is typed counts from the moment something else is meant: the press that follows it takes no focus, so the field would not tell. */
  const typed = (): void => {
    const has = focused();
    const field = [...heights.values()].find((f) => f.input === has);
    if (!field) return;
    field.take();
    field.input.blur();
  };
  panel.addEventListener('click', (e) => void (e.target !== focused() && typed()), { capture: true });
  // (Only these are the panel's: the ship is flown on with all the others.)
  panel.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    const at = e.target as HTMLElement;
    const way = e.code === 'ArrowDown' ? 1 : e.code === 'ArrowUp' ? -1 : 0;
    const enter = e.key === 'Enter' || e.code === 'Enter';
    if (way !== 0) {
      const all = [...panel.querySelectorAll<HTMLElement>('button, input')].filter((b) => !b.closest('[hidden]'));
      const i = all.indexOf(at);
      e.preventDefault();
      all[i < 0 ? 0 : (i + way + all.length) % all.length]?.focus();
    } else if (enter && at instanceof HTMLInputElement) {
      e.preventDefault();
      typed();
      at.closest('.goal-row')?.querySelector<HTMLElement>('button.pick')?.focus();
    } else if ((enter || e.code === 'Space') && at instanceof HTMLButtonElement) {
      // (Pressed here: the game takes the browser's own press away when the key comes up. One that is held is one press.)
      e.preventDefault();
      if (!e.repeat) at.click();
    } else if (!enter && e.code !== 'Space' && e.code !== 'Tab') return;
    e.stopPropagation();
  });

  return {
    root,
    focus() {
      if (panel.hidden || focused() !== null) return;
      before = document.activeElement;
      land(null);
    },
    show(v) {
      const has = focused();
      panel.hidden = v === null;
      if (v === null) {
        built = '';
        if (has !== null) {
          has.blur();
          if (before instanceof HTMLElement && before.isConnected) before.focus();
        }
        return;
      }
      kind.set(v.kind);
      state.set(v.kind === 'plan' ? v.state : '');
      heading.set(v.kind === 'sheet' ? 'Where to?' : v.title);
      back.hidden = v.kind === 'sheet';
      const key = v.kind === 'plan' ? JSON.stringify(v) : JSON.stringify([v.hint, v.goals.map((g) => [g.id, g.title, g.act]), v.groups.map((g) => [g.id, g.title, g.rows.map((r) => [r.id, r.label, r.blocked, r.heights.length])])]);
      if (key !== built) {
        const kept = v.kind === 'sheet' && built !== '' ? body.scrollTop : 0;
        built = key;
        details = new Map();
        heights = new Map();
        const footer = v.kind === 'plan' ? planFoot(v) : [];
        body.replaceChildren(...(v.kind === 'plan' ? planOf(v) : [...v.groups.map(groupOf), ...(v.hint === null ? [] : [el('p', 'goal-hint', [v.hint])]), ...listOf(v.goals)]));
        foot.replaceChildren(...footer);
        foot.hidden = footer.length === 0;
        body.scrollTop = kept;
        // (What had the focus is gone with the old rows, or was only waiting for this.)
        if (has !== null && !(has instanceof HTMLInputElement) && (has === panel || has.hidden || !has.isConnected)) land(has.getAttribute('data-focus'));
      }
      if (v.kind === 'plan') return;
      for (const g of v.goals) details.get(`goal ${g.id}`)?.set(g.detail);
      for (const g of v.groups) {
        details.get(g.id)?.set(g.detail);
        for (const r of g.rows)
          r.heights.forEach((km, i) => {
            const field = heights.get(`${r.id} ${i}`);
            if (!field) return;
            field.km = km;
            const text = String(km);
            // (Not under the hand that types into it.)
            if (field.input !== document.activeElement && field.input.value !== text) field.input.value = text;
          });
      }
    },
    flag(at) {
      flag.hidden = at === null;
      if (at) flag.style.transform = `translate(${at.x.toFixed(1)}px, ${at.y.toFixed(1)}px)`;
    },
    dispose() {
      window.removeEventListener('resize', fit);
      root.remove();
    },
  };
}
