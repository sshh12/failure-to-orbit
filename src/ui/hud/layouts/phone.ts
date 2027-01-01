/**
 * THE HUD FOR THUMBS: three instruments on a strip, the ball between the hands, one card that says what to do, and behind the
 * strip a sheet with everything else. It borrows the desk's parts while the page is held in the hands and gives them back.
 */
import type { ThumbScreen } from '@/core/defs/controlsSlots';
import { svgIcon } from '../../icons';
import { controlIcon } from '../../touch/icons';
import { classFlag, el, hiddenFlag, hudButton, TextSlot, ToneSlot, type Flag } from '../dom';
import { readInstruments, type InstrumentContext, type Shown } from '../registry';
import { phoneBoxes, type PhoneBoxes } from './boxes';

/** A line of the sheet: an act that has no control of its own on the glass. */
export interface SheetAct {
  act: string;
  label: string;
  icon: string;
  on: boolean;
  /** The guide speaks of this one. */
  lead: boolean;
}

/** The desk's parts the phone shows in places of its own. */
export interface DeskParts {
  ball: HTMLElement;
  /** Notes, questions. */
  centre: HTMLElement;
  /** What others say. */
  feed: HTMLElement | null;
  columns: readonly HTMLElement[];
}

export interface PhoneHud {
  readonly root: HTMLElement;
  /** Null: a desk. */
  readonly boxes: PhoneBoxes | null;
  /** Where news stands, for a line of the app's own; null on a desk. */
  readonly news: HTMLElement | null;
  arrange(on: ThumbScreen | null, text: number): void;
  /** Where the guide's and the docking card stand, in either form. */
  card(root: HTMLElement): void;
  /** What the strip shows, by the scheme of the seat; what its sheet offers; a press on it. */
  offer(strip: readonly string[], acts: readonly SheetAct[], lead: boolean): void;
  /** Which way somebody wants the ball twisted, clockwise 1; 0: nobody does. `held`: a thumb is on it. `enough`: and is to let go. */
  twist(way: number, held: boolean, enough: boolean): void;
  open: boolean;
  /** With every refresh of the HUD's text. */
  read(c: InstrumentContext): void;
}

/** Clockwise over the top of the ball, on its rim, and where a thumb takes hold for that. */
const ROUND = { stroke: 'M3.1,5.53A11,11 0 0,1 19.64,4.09', fill: 'M17.96,5.39L21.71,6.84L20.77,2.26Z', width: 1.1 };
const HOLD_HERE = { stroke: 'M3.1,5.53h0', width: 3.6 };

interface Cell {
  root: HTMLElement;
  set(r: Shown): void;
}

function cell(): Cell {
  const value = new TextSlot('');
  const label = new TextSlot('');
  const number = el('b', '', [value.node]);
  const tone = new ToneSlot(number);
  return {
    root: el('div', 'ph-read', [number, el('span', '', [label.node])]),
    set(r) {
      value.set(r.value);
      label.set(r.label);
      tone.set(r.tone);
    },
  };
}

/** As many cells as there are readings. */
function cells(into: HTMLElement): (list: readonly Shown[]) => void {
  const have: Cell[] = [];
  return (list) => {
    while (have.length < list.length) {
      const c = cell();
      have.push(c);
      into.append(c.root);
    }
    while (have.length > list.length) have.pop()!.root.remove();
    list.forEach((r, i) => have[i]!.set(r));
  };
}

/** What the cards say; the numbers of an approach change all the time and take no more room for it. */
const SAID = '.gtitle, .gtext, .gkeys, .ggoals, .gstep-now, .gstep-note, .dk-scope, .toast, .fr-prompt, .fr-line';
const FIT_STEP = 0.05;

const put = (e: HTMLElement, b: { x: number; y: number; w: number; h: number }): void => void Object.assign(e.style, { left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px`, height: `${b.h}px` });

export function createPhoneHud(hud: HTMLElement, desk: DeskParts, onAct: (act: string) => void): PhoneHud {
  const stripCells = el('div', 'ph-strip', [], { 'data-testid': 'strip' });
  const setStrip = cells(stripCells);
  stripCells.append(el('i', 'ph-more'));
  const round = el('div', 'ph-round', [svgIcon(ROUND), svgIcon(HOLD_HERE, { className: 'ph-here' })], { 'data-testid': 'twist' });
  const enoughEl = el('div', 'ph-enough', ['Let go'], { 'aria-hidden': 'true' });
  const dial = el('div', 'ph-dial', [round, enoughEl]);
  const notes = el('div', 'ph-notes');
  const cards = el('div', 'ph-cards');
  const actsEl = el('div', 'ph-acts');
  const reads = el('div', 'ph-reads');
  const setReads = cells(reads);
  const panels = el('div', 'ph-panels');
  const sheet = el('div', 'ph-sheet', [actsEl, reads, panels], { 'data-hud-interactive': '', 'data-testid': 'sheet' });
  const root = el('div', 'ph', [stripCells, dial, cards, notes, sheet]);
  const opened = classFlag(hud, 'ph-open');
  const stripLead = classFlag(stripCells, 'lead');
  const readsShown = hiddenFlag(reads);
  const roundShown = hiddenFlag(round);
  const roundLeft = classFlag(round, 'left');
  const roundHeld = classFlag(round, 'held');
  const enoughShown = hiddenFlag(enoughEl);
  roundShown.set(false);
  enoughShown.set(false);

  let boxes: PhoneBoxes | null = null;
  let guide: HTMLElement | null = null;
  let strip: readonly string[] = [];
  /** The player's size of text, and what the cards said when it was last tried on them. */
  let size = 1;
  let fitted = '';
  let open = false;
  let actsAre = '';
  let lights: { on: Flag; lead: Flag }[] = [];
  /** Where each borrowed part stands on a desk. */
  const homes = new Map<HTMLElement, { parent: ParentNode & Node; before: Node | null }>();

  const borrow = (e: HTMLElement | null, into: HTMLElement): void => {
    if (!e) return;
    if (!homes.has(e) && e.parentElement) {
      const mark = document.createTextNode('');
      e.after(mark);
      homes.set(e, { parent: e.parentElement, before: mark });
    }
    into.append(e);
  };
  const giveBack = (): void => {
    for (const [e, { parent, before }] of homes) {
      parent.insertBefore(e, before);
      if (before) parent.removeChild(before);
    }
    homes.clear();
  };
  /** Of an instruction all has to be seen: the card's text is as large as the player's own only as far as it then has the room. */
  const fit = (): void => {
    if (size === 1) return;
    const said = [...cards.querySelectorAll(SAID)].map((e) => (e.closest('[hidden]') ? '' : e.matches('.dk-scope') ? 'scope' : e.textContent)).join('|');
    if (said === fitted) return;
    fitted = said;
    // (On a low card what others say lies below it, and is not part of what has to fit.)
    cards.classList.add('fitting');
    const fits = (step: number): boolean => {
      cards.style.setProperty('--text', String(1 + step * FIT_STEP));
      return [cards, ...cards.querySelectorAll('.gcard')].every((e) => e.scrollHeight <= e.clientHeight + 1 && e.scrollWidth <= e.clientWidth + 1);
    };
    let most = Math.round((size - 1) / FIT_STEP);
    if (!fits(most)) {
      for (let least = 0; most - least > 1; ) {
        const step = (least + most) >> 1;
        if (fits(step)) least = step;
        else most = step;
      }
      fits(most - 1);
    }
    cards.classList.remove('fitting');
  };
  const setOpen = (on: boolean): void => {
    open = on && boxes !== null;
    opened.set(open);
  };

  return {
    root,
    get boxes() {
      return boxes;
    },
    get news() {
      return boxes && (boxes.form === 'tall' ? cards : notes);
    },
    arrange(on, text) {
      if (!on) {
        if (!boxes) return;
        boxes = null;
        setOpen(false);
        hud.removeAttribute('data-form');
        hud.removeAttribute('data-short');
        hud.removeAttribute('data-tight');
        giveBack();
        return;
      }
      const was = boxes;
      boxes = phoneBoxes(on, text);
      hud.setAttribute('data-form', boxes.form);
      hud.toggleAttribute('data-short', boxes.short);
      hud.toggleAttribute('data-tight', boxes.tight);
      size = text;
      fitted = '';
      cards.style.setProperty('--text', String(text));
      for (const [name, value] of [['--k', String(boxes.k)], ['--text', String(text)], ['--sx', `${boxes.sheet.x}px`], ['--sy', `${boxes.sheet.y}px`], ['--sw', `${boxes.sheet.w}px`], ['--sh', `${boxes.sheet.h}px`]] as const) hud.style.setProperty(name, value);
      put(stripCells, boxes.strip);
      put(dial, boxes.dial);
      put(cards, boxes.card);
      put(notes, boxes.notes);
      put(sheet, boxes.sheet);
      if (was?.form === boxes.form) return;
      borrow(desk.ball, dial);
      const news = this.news!;
      borrow(desk.centre, news);
      borrow(desk.feed, news);
      borrow(guide, cards);
      for (const c of desk.columns) borrow(c, panels);
    },
    card(e) {
      guide = e;
      if (boxes) borrow(e, cards);
      else hud.append(e);
    },
    offer(ids, acts, lead) {
      strip = ids;
      stripLead.set(lead);
      const key = acts.map((a) => `${a.act}|${a.label}|${a.icon}`).join('#');
      if (key !== actsAre) {
        actsAre = key;
        const made = acts.map((a) => hudButton([svgIcon(controlIcon(a.icon)), a.label], 'ph-act', a.label, () => onAct(a.act)));
        made.forEach((b, i) => b.setAttribute('data-act', acts[i]!.act));
        lights = made.map((b) => ({ on: classFlag(b, 'on'), lead: classFlag(b, 'lead') }));
        actsEl.replaceChildren(...made);
      }
      acts.forEach((a, i) => {
        lights[i]!.on.set(a.on);
        lights[i]!.lead.set(a.lead);
      });
    },
    twist(way, held, enough) {
      roundShown.set(way !== 0);
      enoughShown.set(enough);
      roundLeft.set(way < 0);
      roundHeld.set(held);
    },
    get open() {
      return open;
    },
    set open(on) {
      setOpen(on);
    },
    read(c) {
      if (!boxes) return;
      fit();
      const all = readInstruments(strip, 99, c);
      setStrip(all.slice(0, boxes.readings));
      if (!open) return;
      setReads(all.slice(boxes.readings));
      readsShown.set(all.length > boxes.readings);
    },
  };
}
