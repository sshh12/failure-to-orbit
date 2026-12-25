/**
 * WHERE TO? The sheet of things to go for, and on the same panel the plan for the one that was chosen, with Auto under it. It draws the view
 * it is given and says what was pressed; it knows no flight and no planner.
 */
import { AttrSlot, el, hudButton, INTERACTIVE_ATTR, TextSlot } from '../hud/dom';
import { goalScreen } from './screen';
import { GOAL_CSS, GOAL_STYLE_ID } from './style';
import type { AskView, GroupView, LegView, PlanView, RowView } from './view';

export interface GoalPanelOptions {
  /** A thing was chosen. */
  onPick(row: string): void;
  /** One of its heights is another number of km now, or a step more or less. */
  onHeight(row: string, which: number, to: { km: number } | { step: 1 | -1 }): void;
  onAuto(): void;
  onGuide(): void;
  onInstead(): void;
  /** Back from the plan to the things. */
  onBack(): void;
  onClose(): void;
}

export interface GoalPanel {
  readonly root: HTMLElement;
  show(view: AskView | null): void;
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

const name = (cls: string, title: string, text: string, focus: string, press: () => void): HTMLButtonElement => {
  const b = hudButton([text], cls, title, press);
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
  const flag = el('div', 'goal-flag');
  const root = el('div', 'goal', [flag, panel]);
  const kind = new AttrSlot(panel, 'data-kind');
  const state = new AttrSlot(panel, 'data-state');
  panel.hidden = flag.hidden = true;

  const fit = (): void => {
    const { form, point } = goalScreen(window);
    root.setAttribute('data-form', form);
    root.style.setProperty('--gp', String(point));
  };
  fit();
  window.addEventListener('resize', fit);

  /** The body is built again only when its rows are others: a finger that is down on one finds it there when it lifts. */
  let built = '';
  let details = new Map<string, TextSlot>();
  let heights = new Map<string, HTMLInputElement>();

  const heightOf = (row: RowView, which: number): HTMLElement => {
    const words = row.heights.length < 2 ? 'Height' : which === 0 ? 'Lowest' : 'Highest';
    const input = el('input', '', [], { type: 'text', inputmode: 'numeric', 'aria-label': `${words}, km`, autocomplete: 'off' });
    input.addEventListener('change', () => {
      const km = Number(input.value.replace(',', '.'));
      if (Number.isFinite(km)) o.onHeight(row.id, which, { km });
      input.blur();
    });
    input.addEventListener('focus', () => input.select?.());
    heights.set(`${row.id} ${which}`, input);
    const step = (way: 1 | -1): HTMLButtonElement => hudButton([way > 0 ? '+' : '−'], '', `${words} ${way > 0 ? 'up' : 'down'}`, () => o.onHeight(row.id, which, { step: way }));
    return el('div', 'goal-km', [step(-1), input, el('span', '', ['km']), step(1)]);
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
  const planOf = (v: PlanView): (Node | string)[] => [
    el('p', 'goal-lead', [v.lead], { role: 'status' }),
    ...(v.legs.length > 0 ? [legList(v.legs)] : []),
    ...(v.lines.length > 0 ? [el('div', 'goal-lines', v.lines.map((line) => el('p', '', [line])))] : []),
  ];
  const planFoot = (v: PlanView): HTMLElement[] => {
    if (v.state === 'ready') return [name('main', 'Auto flies it', v.sure ? 'Auto, all the same' : 'Auto', 'goal-auto', () => o.onAuto()), name('', 'You fly it, and are shown how', 'Guide me', 'goal-guide', () => o.onGuide())];
    return v.instead === null ? [] : [name('main', 'See the plan for that', v.instead, 'goal-instead', () => o.onInstead())];
  };

  return {
    root,
    show(v) {
      panel.hidden = v === null;
      if (v === null) {
        built = '';
        return;
      }
      kind.set(v.kind);
      state.set(v.kind === 'plan' ? v.state : '');
      heading.set(v.kind === 'sheet' ? 'Where to?' : v.title);
      back.hidden = v.kind === 'sheet';
      const key = v.kind === 'plan' ? JSON.stringify(v) : JSON.stringify([v.hint, v.groups.map((g) => [g.id, g.title, g.rows.map((r) => [r.id, r.label, r.blocked, r.heights.length])])]);
      if (key !== built) {
        const kept = v.kind === 'sheet' && built !== '' ? body.scrollTop : 0;
        built = key;
        details = new Map();
        heights = new Map();
        const footer = v.kind === 'plan' ? planFoot(v) : [];
        body.replaceChildren(...(v.kind === 'plan' ? planOf(v) : [...v.groups.map(groupOf), ...(v.hint === null ? [] : [el('p', 'goal-hint', [v.hint])])]));
        foot.replaceChildren(...footer);
        foot.hidden = footer.length === 0;
        body.scrollTop = kept;
      }
      if (v.kind === 'plan') return;
      for (const g of v.groups) {
        details.get(g.id)?.set(g.detail);
        for (const r of g.rows)
          r.heights.forEach((km, i) => {
            const input = heights.get(`${r.id} ${i}`);
            const text = String(km);
            // (Not under the hand that types into it.)
            if (input && input !== document.activeElement && input.value !== text) input.value = text;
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
