/** The controls on the glass, one drawing for each family. Each writes only what changed. */
import { clamp } from '@/core/math/scalar';
import { AttrSlot, classFlag, el, hiddenFlag, TextSlot, type Flag } from '../hud/dom';
import { svgIcon } from '../icons';
import { controlIcon } from './icons';
import type { PlacedItem } from './place';

/** Where a lever stands: what is asked of the engine (the mark) and what it gives (the bar), -1..1 for one that springs back to its middle. */
export interface LeverView {
  asked: number;
  applied: number | null;
  /** Where whoever shows the way wants it; null: it may stand as it does. */
  wanted?: number | null;
  /** Somebody else has it: the assist or a plan. */
  other: boolean;
}

export interface ControlView {
  held: boolean;
  on: boolean;
  /** The guide speaks of this one. */
  lead: boolean;
  /** Which way it is to go, forward 1; 0: nobody says. */
  way: number;
  /** Where a stick is to be pushed, right and up; null: nobody says. */
  aim: { x: number; y: number } | null;
  /** Share of the time it has to be held. */
  holding: number | null;
  lever: LeverView | null;
  /** The stick under the thumb: its middle on the glass, its push right and up, and whether it is at the rim. */
  stick: { x: number; y: number; toX: number; toY: number; rim: boolean } | null;
}

export interface Control {
  readonly root: HTMLElement;
  place(p: PlacedItem): void;
  draw(v: ControlView): void;
}

/** A style written only when it changes. */
function styleSlot(e: HTMLElement, name: 'transform' | 'width' | 'height' | 'backgroundImage'): (v: string) => void {
  let cur = '';
  return (v) => {
    if (v !== cur) e.style[name] = cur = v;
  };
}

function base(p: PlacedItem, cls: string, inside: (Node | string)[]): { root: HTMLElement; at(x: number, y: number): void; place: Control['place']; flags: Record<'held' | 'on' | 'lead', Flag> } {
  const root = el('div', `g-c ${p.round ? 'round' : 'square'} ${cls}`.trim(), inside, { 'data-slot': p.slot });
  const move = styleSlot(root, 'transform');
  const width = styleSlot(root, 'width');
  const height = styleSlot(root, 'height');
  let size = p.drawn;
  const at = (x: number, y: number): void => move(`translate(${(x - size.w / 2).toFixed(1)}px, ${(y - size.h / 2).toFixed(1)}px)`);
  return {
    root,
    at,
    place(q) {
      size = q.drawn;
      width(`${q.drawn.w.toFixed(1)}px`);
      height(`${q.drawn.h.toFixed(1)}px`);
      at(q.x, q.y);
    },
    flags: { held: classFlag(root, 'held'), on: classFlag(root, 'on'), lead: classFlag(root, 'lead') },
  };
}

const word = (label: string): HTMLElement => el('span', 'g-w', [label]);
const HOLD_STEPS = 24;

function button(p: PlacedItem): Control {
  const way = el('i', 'g-hold');
  const b = base(p, p.slot === 'main' ? 'main' : `${p.act ?? ''}${p.at === 'rudder' ? ' alone' : ''}`, [...(p.icon ? [svgIcon(controlIcon(p.icon))] : []), ...(p.label ? [word(p.label)] : []), ...(p.round ? [way] : [])]);
  const holding = classFlag(b.root, 'holding');
  const grow = styleSlot(way, 'transform');
  return {
    root: b.root,
    place: b.place,
    draw(v) {
      b.flags.held.set(v.held);
      b.flags.on.set(v.on);
      b.flags.lead.set(v.lead);
      holding.set(v.holding !== null);
      grow(`scale(${(1.6 - 0.6 * (Math.round((v.holding ?? 0) * HOLD_STEPS) / HOLD_STEPS)).toFixed(3)})`);
    },
  };
}

function stick(p: PlacedItem): Control {
  const knob = el('i', 'g-knob');
  const aim = el('i', 'g-aim');
  const b = base(p, 'stick', [aim, knob, word(p.label)]);
  const rim = classFlag(b.root, 'rim');
  const aims = hiddenFlag(aim);
  const turnAim = styleSlot(aim, 'transform');
  const push = styleSlot(knob, 'transform');
  let rest = p;
  return {
    root: b.root,
    place(q) {
      rest = q;
      b.place(q);
    },
    draw(v) {
      b.flags.held.set(v.stick !== null);
      b.flags.lead.set(v.lead);
      rim.set(v.stick?.rim === true);
      aims.set(v.aim !== null);
      if (v.aim) turnAim(`rotate(${Math.round(Math.atan2(v.aim.x, v.aim.y) * (180 / Math.PI))}deg)`);
      const s = v.stick ?? { x: rest.x, y: rest.y, toX: 0, toY: 0 };
      b.at(s.x, s.y);
      const way = rest.drawn.w * 0.34;
      push(`translate(${(s.toX * way).toFixed(1)}px, ${(-s.toY * way).toFixed(1)}px)`);
    },
  };
}

/** One that springs back to its middle: ahead and back from there. */
/** A whole push of a lever that springs back, in shares of its length from the middle, and how much of that is nothing yet. */
const SPRING = { way: 0.36, dead: 0.12 };
/** How hard a thumb at this height pushes it, -1..1: by where it is and not by how far it went, for the ends of the lever say what they do. */
export function springPush(p: Pick<PlacedItem, 'y' | 'drawn'>, thumbY: number): number {
  const out = (p.y - thumbY) / (p.drawn.h * SPRING.way);
  return Math.sign(out) * clamp((Math.abs(out) - SPRING.dead) / (1 - SPRING.dead), 0, 1);
}

function springLever(p: PlacedItem): Control {
  const knob = el('i', 'g-knob', [word(p.label)]);
  const b = base(p, 'spring', [el('span', 'g-end', ['Forward']), knob, el('span', 'g-end', ['Back'])]);
  const push = styleSlot(knob, 'transform');
  const ahead = classFlag(b.root, 'ahead');
  const back = classFlag(b.root, 'back');
  let tall = p.drawn.h;
  return {
    root: b.root,
    place(q) {
      tall = q.drawn.h;
      b.place(q);
    },
    draw(v) {
      b.flags.held.set(v.held);
      b.flags.lead.set(v.lead);
      ahead.set(v.lead && v.way > 0);
      back.set(v.lead && v.way < 0);
      push(`translateY(${((v.lever?.asked ?? 0) * tall * -SPRING.way).toFixed(1)}px)`);
    },
  };
}

function lever(p: PlacedItem): Control {
  const bar = el('i', 'g-bar');
  const ask = el('i', 'g-ask');
  const want = el('i', 'g-want', [], { 'data-testid': 'glass-want' });
  const number = new TextSlot('');
  const b = base(p, 'lever', [bar, ask, want, word(p.label), el('b', 'g-n', [number.node])]);
  const other = classFlag(b.root, 'other');
  const barAt = styleSlot(bar, 'transform');
  const askAt = styleSlot(ask, 'transform');
  const wantAt = styleSlot(want, 'transform');
  const wantShown = hiddenFlag(want);
  wantShown.set(false);
  return {
    root: b.root,
    place: b.place,
    draw(v) {
      const { asked, applied, wanted, other: elsewhere }: LeverView = v.lever ?? { asked: 0, applied: null, other: false };
      b.flags.held.set(false);
      b.flags.lead.set(v.lead);
      other.set(elsewhere);
      wantShown.set(wanted != null);
      barAt(`scaleY(${Math.max(0, Math.min(1, applied ?? asked)).toFixed(3)})`);
      askAt(`translateY(${((1 - Math.max(0, Math.min(1, asked))) * 100).toFixed(1)}%)`);
      if (wanted != null) wantAt(`translateY(${((1 - Math.max(0, Math.min(1, wanted))) * 100).toFixed(1)}%)`);
      number.set(`${Math.round(asked * 100)}`);
    },
  };
}

/** A lever that lies: its mark goes sideways. */
function slider(p: PlacedItem): Control {
  const knob = el('i', 'g-knob');
  const b = base(p, 'slider', [knob, word(p.label)]);
  const push = styleSlot(knob, 'transform');
  let wide = p.drawn.w;
  return {
    root: b.root,
    place(q) {
      wide = q.drawn.w;
      b.place(q);
    },
    draw(v) {
      b.flags.held.set(v.held);
      b.flags.lead.set(v.lead);
      push(`translateX(${((v.lever?.asked ?? 0) * wide * 0.4).toFixed(1)}px)`);
    },
  };
}

function quiet(p: PlacedItem): Control {
  const b = base(p, p.kind, [svgIcon(controlIcon(p.icon ?? 'more')), word(p.label)]);
  const said = new AttrSlot(b.root, 'aria-label');
  said.set(p.label);
  return {
    root: b.root,
    place: b.place,
    draw(v) {
      b.flags.held.set(v.held);
      b.flags.lead.set(v.lead);
    },
  };
}

export function drawControl(p: PlacedItem): Control {
  switch (p.kind) {
    case 'stick':
      return stick(p);
    case 'lever':
    case 'bells':
      return lever(p);
    case 'springLever':
      return springLever(p);
    case 'slider':
      return slider(p);
    case 'dial':
    case 'strip':
      return quiet(p);
    default:
      return button(p);
  }
}
