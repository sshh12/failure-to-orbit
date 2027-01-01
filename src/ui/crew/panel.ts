/**
 * THE CREWS' PANEL and the card of an invitation. It draws the view it is given and puts what is pressed into one act on a crew;
 * the button that was pressed waits for the server's answer, and a refusal's sentence stands where it was asked.
 */
import type { CrewAsk } from '@/core/contracts/session';
import { el, INTERACTIVE_ATTR, ownsWheel, TextSlot } from '../hud/dom';
import { HURRY, noSecondAnswer } from '../touch/second';
import { panelSize } from './size';
import { CREW_CSS, CREW_STYLE_ID } from './style';
import type { CrewmateView, CrewsView, CrewView, InvitationView } from './view';

/** How long a button that asks whether one is sure waits for the second press, ms. */
const SURE_MS = 4000;

export interface CrewPanelOptions {
  /** Null: it is done; else why not. */
  ask(ask: CrewAsk): Promise<string | null>;
  onClose(): void;
}

export interface CrewPanel {
  readonly root: HTMLElement;
  /** Null: shut. `flight`: the ship is still flown beside it. */
  show(view: CrewsView | null, over: 'menu' | 'flight'): void;
  /** The invitation that waits for an answer; null: none, or somebody else shows it. */
  card(view: InvitationView | null): void;
  dispose(): void;
}

function button(text: string, focus: string, cls: string, press: () => void): HTMLButtonElement {
  const b = el('button', cls, [text], { type: 'button', 'data-focus': focus, [INTERACTIVE_ATTR]: '' });
  // (A click takes no focus: in a flight the keys go on flying.)
  b.addEventListener('pointerdown', (e) => e.preventDefault());
  b.addEventListener('click', () => {
    if (b.getAttribute('aria-disabled') !== 'true') press();
  });
  return b;
}

/** A line for what the server answered; empty and hidden while it has nothing to say. */
function answerLine(): { root: HTMLElement; say(text: string): void } {
  const text = new TextSlot('');
  const root = el('p', 'crew-said', [text.node], { role: 'status', 'data-testid': 'crew-said' });
  root.hidden = true;
  return {
    root,
    say(t) {
      text.set(t);
      root.hidden = t === '';
    },
  };
}

export function createCrewPanel(o: CrewPanelOptions): CrewPanel {
  if (!document.getElementById(CREW_STYLE_ID)) {
    const style = el('style', '', [CREW_CSS]);
    style.id = CREW_STYLE_ID;
    document.head.append(style);
  }
  const body = el('div', 'crew-body');
  const close = button('Close', 'crew-close', 'plain', () => o.onClose());
  const panel = el('div', 'crew-panel', [el('div', 'crew-head', [el('h2', '', ['Crews']), close]), body], { role: 'dialog', 'aria-label': 'Crews', 'data-testid': 'crew-panel', [INTERACTIVE_ATTR]: '' });
  ownsWheel(panel);
  const back = el('div', 'crew-back');
  back.addEventListener('click', () => o.onClose());
  const cardText = new TextSlot('');
  const cardSaid = answerLine();
  let cardCrew = '';
  const card = el('div', 'crew-card', [], { role: 'alertdialog', 'data-testid': 'crew-card', [INTERACTIVE_ATTR]: '' });
  const root = el('div', 'crew', [back, panel, card]);
  root.hidden = panel.hidden = back.hidden = card.hidden = true;

  const fingers = window.matchMedia?.('(pointer: coarse)');
  const fit = (): void => {
    const { point, form } = panelSize(window, fingers?.matches ?? false);
    root.style.setProperty('--c', `${point}px`);
    root.setAttribute('data-form', form);
  };
  fit();
  window.addEventListener('resize', fit);

  /** The open panel says why nothing can be asked; the card is shown only when it can be answered. */
  let closed = false;
  let waiting = false;
  /** What was said last, by where: it outlives a redraw of the panel. */
  const said = new Map<string, string>();
  const lines = new Map<string, ReturnType<typeof answerLine>>();
  const say = (at: string, text: string): void => {
    if (text === '') said.delete(at);
    else said.set(at, text);
    lines.get(at)?.say(text);
  };
  const enable = (): void => {
    for (const b of root.querySelectorAll('button')) if (b !== close) b.setAttribute('aria-disabled', String(waiting || closed));
  };
  const ask = async (at: string, what: CrewAsk): Promise<boolean> => {
    if (waiting || closed) return false;
    waiting = true;
    enable();
    said.clear();
    for (const line of lines.values()) line.say('');
    const no = await o.ask(what);
    waiting = false;
    enable();
    say(at, no ?? '');
    return no === null;
  };

  /** Puts somebody out, or oneself: asked twice, on the same button. */
  const sure = (text: string, question: string, focus: string, press: () => void): HTMLButtonElement => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let asked = 0;
    const label = new TextSlot(text);
    const calm = (): void => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      label.set(text);
      b.classList.remove('sure');
    };
    const b = button('', focus, 'plain', () => {
      if (timer !== null) {
        // (The second one of a double tap has read no question.)
        const hurried = performance.now() - asked < HURRY.ms;
        asked = performance.now();
        if (hurried) return;
        calm();
        press();
        return;
      }
      asked = performance.now();
      label.set(question);
      b.classList.add('sure');
      timer = setTimeout(calm, SURE_MS);
    });
    b.replaceChildren(label.node);
    return b;
  };

  /** The fields outlive a redraw: what is typed into them stays. */
  const fields = new Map<string, HTMLInputElement>();
  const field = (id: string, label: string, most: number, enter: (input: HTMLInputElement) => void): HTMLInputElement => {
    const old = fields.get(id);
    if (old) return old;
    const input = el('input', '', [], { type: 'text', placeholder: label, 'aria-label': label, maxlength: String(most), autocomplete: 'off', spellcheck: 'false', 'data-focus': id });
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      enter(input);
    });
    fields.set(id, input);
    return input;
  };
  /** Asks what a field says, and empties it when it was done. */
  const send = (at: string, input: HTMLInputElement, what: (text: string) => CrewAsk): void => {
    // (What was pasted may hold tabs, which no name on the wire does.)
    const text = input.value.replaceAll(/\p{Cc}+/gu, ' ').trim();
    if (text === '') return input.focus();
    void ask(at, what(text)).then((done) => void (done && (input.value = '')));
  };

  let places = new Map<string, { where: TextSlot; row: HTMLElement }>();
  let near = new Map<string, HTMLElement>();

  const personRow = (c: CrewView, p: CrewmateView): HTMLElement => {
    const where = new TextSlot(p.where);
    const acts = c.leads && !p.me
      ? [
          sure('Make lead', `Let ${p.name} lead?`, `crew-lead ${c.id} ${p.id}`, () => void ask(c.id, { crew: c.id, lead: p.id })),
          sure('Remove', 'Really remove?', `crew-remove ${c.id} ${p.id}`, () => void ask(c.id, { crew: c.id, remove: p.id })),
        ]
      : [];
    const row = el('li', 'crew-person', [el('div', 'crew-who', [el('b', '', [p.name]), ...(p.lead ? [el('small', '', ['leads'])] : []), el('span', '', [where.node])]), ...acts], { 'data-person': p.name });
    places.set(`${c.id} ${p.id}`, { where, row });
    return row;
  };
  const askedRow = (c: CrewView, p: { id: string; name: string }): HTMLElement =>
    el('li', 'crew-person', [el('div', 'crew-who', [el('b', '', [p.name]), el('span', '', ['asked, no answer yet'])]), ...(c.leads ? [button('Withdraw', `crew-remove ${c.id} ${p.id}`, 'plain', () => void ask(c.id, { crew: c.id, remove: p.id }))] : [])], { 'data-asked': p.name });

  const line = (at: string): HTMLElement => {
    const l = answerLine();
    l.say(said.get(at) ?? '');
    lines.set(at, l);
    return l.root;
  };
  const crewOf = (c: CrewView): HTMLElement => {
    const lead = c.people.find((p) => p.lead);
    const near_ = el('div', 'crew-near');
    near.set(c.id, near_);
    const invite = (input: HTMLInputElement): void => send(c.id, input, (who) => ({ crew: c.id, invite: who }));
    const callsign = field(`crew-callsign ${c.id}`, 'Callsign', 14, invite);
    return el(
      'section',
      'crew-one',
      [
        el('div', 'crew-title', [el('h3', '', [c.name]), sure('Leave', 'Really leave?', `crew-leave ${c.id}`, () => void ask(c.id, { crew: c.id, remove: c.people.find((p) => p.me)!.id }))]),
        el('ul', '', [...c.people.map((p) => personRow(c, p)), ...c.asked.map((p) => askedRow(c, p))]),
        ...(c.leads ? [el('div', 'crew-ask', [callsign, button('Invite', `crew-invite ${c.id}`, '', () => invite(callsign))]), near_] : [el('p', 'crew-note', [`${lead?.name ?? 'The lead'} says who is in it.`])]),
        line(c.id),
      ],
      { 'data-crew': c.name },
    );
  };
  const meant = noSecondAnswer();
  const reply = (at: string, crew: string, answer: boolean): void => void (meant(crew) && ask(at, { crew, answer }));
  const invitedRow = (i: InvitationView): HTMLElement =>
    el('div', 'crew-invited', [el('p', '', [i.text]), button('Join', `crew-yes ${i.crew}`, 'main', () => reply('invited', i.crew, true)), button('No', `crew-no ${i.crew}`, '', () => reply('invited', i.crew, false))]);
  const draw = (v: CrewsView): HTMLElement[] => {
    const create = (input: HTMLInputElement): void => send('new', input, (name) => ({ crew: null, name }));
    const name = field('crew-name', 'Name of a new crew', 32, create);
    return [
      ...(v.closed === null ? [] : [el('p', 'crew-closed', [v.closed])]),
      ...v.invitations.map(invitedRow),
      line('invited'),
      ...v.crews.map(crewOf),
      ...(v.crews.length > 0 ? [] : [el('p', 'crew-note', ['People in a crew fly each other\'s ships, and a ship can belong to all of them.'])]),
      el('div', 'crew-ask', [name, button('New crew', 'crew-new', v.crews.length === 0 && v.invitations.length === 0 ? 'main' : '', () => create(name))]),
      line('new'),
    ];
  };

  let built = '';
  /** What had the focus when the panel opened. */
  let before: Element | null = null;
  let nearWas = '';
  const cardAnswer = (yes: boolean): void => reply('card', cardCrew, yes);
  card.append(el('p', '', [cardText.node]), button('Join', 'crew-card-yes', 'main', () => cardAnswer(true)), button('No', 'crew-card-no', '', () => cardAnswer(false)), cardSaid.root);
  lines.set('card', cardSaid);

  // Keys typed here are nobody else's, and Escape shuts the panel before it means anything to what lies under it.
  root.addEventListener('keydown', (e) => e.stopPropagation());
  const onKey = (e: KeyboardEvent): void => {
    if (panel.hidden || e.isComposing) return;
    if (e.code === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      o.onClose();
    } else if (root.getAttribute('data-over') === 'menu' && !root.contains(e.target as Node | null)) {
      e.stopImmediatePropagation();
      if (e.key !== 'Tab') return;
      e.preventDefault();
      close.focus();
    }
  };
  window.addEventListener('keydown', onKey, { capture: true });

  const seen = (): void => void (root.hidden = panel.hidden && card.hidden);
  return {
    root,
    show(v, over) {
      const opens = panel.hidden && v !== null;
      const closes = !panel.hidden && v === null;
      if (opens) before = document.activeElement;
      panel.hidden = back.hidden = v === null;
      seen();
      if (v === null) {
        built = '';
        said.clear();
        closed = false;
        enable();
        // The keys go back to where they were.
        const has = document.activeElement;
        if (closes && has instanceof HTMLElement && root.contains(has)) {
          has.blur();
          if (before instanceof HTMLElement && before.isConnected) before.focus();
        }
        return;
      }
      root.setAttribute('data-over', over);
      closed = v.closed !== null;
      const key = JSON.stringify([v.closed, v.invitations, v.crews.map((c) => [c.id, c.name, c.leads, c.asked, c.people.map((p) => [p.id, p.name, p.lead])])]);
      if (key !== built) {
        built = key;
        const typing = document.activeElement;
        const at = body.scrollTop;
        places = new Map();
        near = new Map();
        lines.clear();
        lines.set('card', cardSaid);
        body.replaceChildren(...draw(v));
        nearWas = '';
        body.scrollTop = at;
        if (typing instanceof HTMLInputElement && body.contains(typing)) typing.focus();
      }
      for (const c of v.crews)
        for (const p of c.people) {
          const place = places.get(`${c.id} ${p.id}`);
          place?.where.set(p.where);
          place?.row.setAttribute('data-here', String(p.here));
        }
      const nearIs = JSON.stringify(v.crews.map((c) => c.near));
      if (nearIs !== nearWas) {
        nearWas = nearIs;
        for (const c of v.crews) near.get(c.id)?.replaceChildren(...c.near.map((p) => button(`Invite ${p.name}`, `crew-invite ${c.id} ${p.id}`, '', () => void ask(c.id, { crew: c.id, invite: p.id }))));
      }
      enable();
      // (In the menu the keys are the panel's from here.)
      if (opens && over === 'menu') close.focus();
    },
    card(v) {
      if (v === null || v.crew !== cardCrew) say('card', '');
      card.hidden = v === null;
      seen();
      if (v === null) return;
      cardCrew = v.crew;
      cardText.set(v.text);
    },
    dispose() {
      window.removeEventListener('resize', fit);
      window.removeEventListener('keydown', onKey, { capture: true });
      root.remove();
    },
  };
}
