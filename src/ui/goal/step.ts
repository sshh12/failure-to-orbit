/** The card of the goal that is under way: who has the ship, what it does now and until when, what comes next, and how to take it or give it back. */
import { AttrSlot, el, hiddenFlag, hudButton, INTERACTIVE_ATTR, ownsWheel, TextSlot } from '../hud/dom';
import { addGoalStyles, legList } from './panel';
import type { StepAct, StepView } from './view';

export interface StepCard {
  readonly root: HTMLElement;
  show(view: StepView | null): void;
}

const ACTS: Readonly<Record<StepAct, readonly [label: string, title: string, main: boolean]>> = {
  takeOver: ['Take over', 'You have the ship; Auto takes it back when you press it again', false],
  auto: ['Auto', 'Auto flies on from here', true],
  skip: ['Skip ahead', 'Speed time up to the next step', false],
  alone: ['No guide', 'Fly on without being shown how', false],
  other: ['Go elsewhere', 'Choose another goal', false],
  drop: ['OK', 'Put this card away', false],
  never: ['Never mind', 'The ship flies on as it does', false],
  callOff: ['Call off', 'Auto does not take the ship', false],
};

export function createStepCard(onAct: (act: StepAct) => void): StepCard {
  addGoalStyles();
  const [mode, now, left, next, note] = [0, 1, 2, 3, 4].map(() => new TextSlot('')) as [TextSlot, TextSlot, TextSlot, TextSlot, TextSlot];
  const nextLine = el('div', 'gstep-next', ['Then: ', next.node]);
  const noteLine = el('div', 'gstep-note', [note.node]);
  const nextShow = hiddenFlag(nextLine);
  const noteShow = hiddenFlag(noteLine);
  const acts = el('div', 'gstep-acts');
  const buttons = new Map((Object.keys(ACTS) as StepAct[]).map((act) => {
    const [label, title, main] = ACTS[act];
    const b = hudButton([label], main ? 'main' : '', title, () => onAct(act));
    b.setAttribute('data-focus', `goal-step-${act}`);
    b.setAttribute('data-act', act);
    return [act, { b, show: hiddenFlag(b) }] as const;
  }));
  let all = false;
  const list = el('div', 'gstep-all', [], { 'data-hud-interactive': '' });
  const toggle = (): void => {
    all = !all;
    root.toggleAttribute('data-all', all);
    more.setAttribute('aria-expanded', String(all));
  };
  const more = hudButton(['All steps'], 'gstep-more', 'The whole way', toggle);
  const moreShow = hiddenFlag(more);
  acts.append(...[...buttons.values()].map(({ b }) => b), more);
  const line = el('div', 'gstep-line', [el('span', 'gstep-mode', [mode.node]), el('span', 'gstep-now', [now.node], { role: 'status' }), el('span', 'gstep-left', [left.node])]);
  // (On a phone the line is all there is of it until it is tapped.)
  line.addEventListener('click', toggle);
  const root = el('div', 'gstep', [line, nextLine, noteLine, list, acts], { [INTERACTIVE_ATTR]: '', 'data-testid': 'goal-step' });
  ownsWheel(root);
  const tone = new AttrSlot(root, 'data-tone');
  const title = new AttrSlot(root, 'title');
  root.hidden = true;
  let listed = '';

  return {
    root,
    show(v) {
      root.hidden = v === null;
      if (v === null) return;
      tone.set(v.tone);
      title.set(v.title);
      mode.set(v.mode);
      now.set(v.now);
      left.set(v.left ?? '');
      next.set(v.next ?? '');
      nextShow.set(v.next !== null);
      note.set(v.note ?? '');
      noteShow.set(v.note !== null);
      for (const [act, { show }] of buttons) show.set(v.acts.includes(act));
      moreShow.set(v.legs.length > 1);
      const key = JSON.stringify(v.legs);
      if (key !== listed) {
        listed = key;
        list.replaceChildren(legList(v.legs));
      }
    },
  };
}
