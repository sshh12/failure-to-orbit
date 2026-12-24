/**
 * THE PLACES FOR THUMBS: one table for every vehicle, so a thumb finds the big button, Use and the lever where they were in
 * the last one. A scheme names slots; what stands in a slot is a stick, a lever or a button by the scheme's `surfaces`.
 */
import type { Act, Bind, ByMode, ControlScheme, Surface } from '../contracts/control';

export type SurfaceKind = Extract<Surface['kind'], string>;

/** Points from a corner of the usable screen to the middle of the control. */
export interface SlotPlace {
  /** Top or bottom, then left, centre or right. */
  corner: 'tl' | 'tc' | 'tr' | 'bl' | 'bc' | 'br';
  x: number;
  y: number;
  /** As drawn. */
  w: number;
  h: number;
  /** Across the circle that takes the touch of a round control; absent = a square one, touched where it is drawn. */
  finger?: number;
  /** Its height on a screen lower than `LOW_SCREEN`. */
  low?: number;
}

const round = (corner: SlotPlace['corner'], x: number, y: number, size: number, finger = size + 8): SlotPlace => ({ corner, x, y, w: size, h: size, finger });
const square = (corner: SlotPlace['corner'], x: number, y: number, w: number, h: number): SlotPlace => ({ corner, x, y, w, h });

/** Where they are however the phone is held. */
const BOTH = {
  lever: { ...square('br', 32, 150, 56, 212), low: 190 },
  main: round('br', 116, 52, 80, 96),
  edge1: round('br', 32, 36, 56),
  edge2: round('br', 32, 108, 56),
  edge3: round('br', 32, 176, 56),
  menu: round('tr', 22, 22, 44, 48),
  map: round('tr', 78, 22, 44, 48),
  steady: square('tl', 28, 24, 56, 40),
  auto: square('tl', 96, 24, 60, 40),
} satisfies Record<string, SlotPlace>;

const WIDE = {
  ...BOTH,
  stick: round('bl', 118, 104, 112),
  rudder: square('bl', 118, 48, 212, 56),
  left2: square('bl', 118, 112, 128, 44),
  use: round('br', 204, 40, 60),
  a: round('br', 108, 142, 56),
  b: round('br', 182, 122, 56),
  c: round('br', 104, 212, 56),
  d: round('br', 178, 194, 56),
  dial: round('bc', -8, 62, 116, 116),
  strip: square('tc', 0, 22, 300, 40),
} satisfies Record<string, SlotPlace>;

export type TouchSlot = keyof typeof WIDE;

const TALL: Record<TouchSlot, SlotPlace> = {
  ...BOTH,
  stick: round('bl', 76, 104, 112),
  rudder: square('bl', 84, 48, 160, 56),
  left2: square('bl', 76, 116, 128, 44),
  use: round('br', 112, 140, 60),
  a: round('br', 112, 212, 56),
  b: round('br', 112, 284, 56),
  c: round('br', 32, 296, 56),
  d: round('br', 184, 312, 56),
  dial: round('bl', 76, 262, 116, 116),
  strip: square('tc', 0, 76, 300, 40),
};

/** Wide: held across. Tall: held upright. */
export const TOUCH_SLOTS: Readonly<Record<'wide' | 'tall', Readonly<Record<TouchSlot, SlotPlace>>>> = { wide: WIDE, tall: TALL };

/** The parts of a control that a scheme may name; '' = the control itself. */
export const SURFACE_PARTS: Readonly<Record<SurfaceKind, readonly string[]>> = {
  stick: ['x', 'y', 'rim'],
  lever: ['', 'top', 'stop', 'bottom'],
  springLever: ['', 'top', 'stop', 'bottom'],
  bells: ['', 'top', 'stop', 'bottom'],
  slider: ['', 'centre'],
  button: ['', 'slide', 'held'],
  dial: ['twist'],
  strip: [''],
};

/** The value a scheme gives in a mode. */
export function inMode<T>(value: ByMode<T> | undefined, mode: string): T | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, T>)[mode] : (value as T | undefined);
}

export interface TouchRef {
  /** A slot, or 'look': the free screen. */
  slot: string;
  part: string;
}

/** 'stick.x' is a part of a control, 'c-a' two buttons against each other, 'look.x' a finger on the free screen. */
export function touchRefs(text: string): TouchRef[] {
  return text.split('-').map((one) => {
    const dot = one.indexOf('.');
    return dot < 0 ? { slot: one, part: '' } : { slot: one.slice(0, dot), part: one.slice(dot + 1) };
  });
}

/** What moves a binding by touch in a mode; the first that is held wins. */
export function bindTouches(b: Pick<Bind, 'touch'>, mode: string): readonly string[] {
  const t = inMode<string | string[]>(b.touch, mode);
  return t === undefined ? [] : typeof t === 'string' ? [t] : t;
}

/** The control that does an act in a mode; null = it has none on the glass and is on the sheet. */
export function actTouch(a: Pick<Act, 'touch'>, mode: string): TouchRef | null {
  const t = inMode(a.touch, mode);
  return t === undefined || t === 'sheet' ? null : touchRefs(t)[0]!;
}

/** One control on the glass. */
export interface ThumbControl {
  slot: TouchSlot;
  kind: SurfaceKind;
  label: string;
  /** What a press of it does; null when it moves channels or only shows. */
  act: Act | null;
}

/** Everything a scheme puts on the glass in a mode, each slot once. The scheme is one the loader has checked. */
export function thumbControls(scheme: Pick<ControlScheme, 'bind' | 'acts' | 'surfaces'>, mode: string): ThumbControl[] {
  const out = new Map<string, ThumbControl>();
  const at = (slot: string): ThumbControl => {
    const found = out.get(slot) ?? { slot: slot as TouchSlot, kind: 'button', label: '', act: null };
    out.set(slot, found);
    return found;
  };
  for (const s of scheme.surfaces) {
    const label = inMode(s.label, mode);
    if (label === undefined || (s.mode !== undefined && s.mode !== mode)) continue;
    Object.assign(at(s.slot), { kind: inMode<SurfaceKind>(s.kind, mode) ?? 'button', label });
  }
  for (const b of scheme.bind) for (const t of bindTouches(b, mode)) for (const r of touchRefs(t)) if (r.slot !== 'look') at(r.slot);
  for (const a of scheme.acts) {
    const r = actTouch(a, mode);
    if (r === null) continue;
    const control = at(r.slot);
    if (r.part !== '') continue;
    control.act = a;
    control.label ||= a.label;
  }
  return [...out.values()];
}

/** A screen in points, and what notch, corners and home bar take of each side. */
export interface ThumbScreen {
  width: number;
  height: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface PlacedSlot {
  slot: TouchSlot;
  /** Middle of the control. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** What takes the touch, about the same middle: a circle when round. */
  touch: { w: number; h: number; round: boolean };
}

const LOW_SCREEN = 350;
/** The least screens the two layouts have room on; on a smaller one everything shrinks alike. */
const ROOM = { wide: { width: 640, height: 340 }, tall: { width: 360, height: 560 } };
const SIDE = 10;
const TOP = 6;
/** The least a finger hits. */
const LEAST = 44;

/** Where a slot lies on a screen; `size` is the player's own wish. */
export function placeSlot(slot: TouchSlot, on: ThumbScreen, size = 1): PlacedSlot {
  const form = on.width > on.height ? 'wide' : 'tall';
  const p = TOUCH_SLOTS[form][slot];
  const k = size * Math.min(1, on.width / ROOM[form].width, on.height / ROOM[form].height);
  const left = on.left + SIDE * k;
  const right = on.width - on.right - SIDE * k;
  const w = p.w * k;
  const h = (on.height / k < LOW_SCREEN ? (p.low ?? p.h) : p.h) * k;
  const finger = Math.max(LEAST, (p.finger ?? 0) * k);
  return {
    slot,
    x: p.corner[1] === 'l' ? left + p.x * k : p.corner[1] === 'r' ? right - p.x * k : (left + right) / 2 + p.x * k,
    y: p.corner[0] === 't' ? on.top + (TOP + p.y) * k : on.height - on.bottom - (SIDE + p.y) * k,
    w,
    h,
    touch: p.finger !== undefined ? { w: finger, h: finger, round: true } : { w: Math.max(LEAST, w), h: Math.max(LEAST, h), round: false },
  };
}
