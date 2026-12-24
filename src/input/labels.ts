/**
 * What the player presses for something now: the key's cap, the pad's own print, or the word on the glass and its slot. The
 * one place that turns codes into words, so that a text never tells a thumb to press Space.
 */
import type { PadButton } from '@/core/contracts/control';
import type { Pad, PadFamily } from './devices/pad';
import type { Device, Hands } from './hands';
import type { BoundAct, BoundChannel, SchemeMode } from './schemes';

export interface PressLabel {
  device: Device;
  /** 'Space', 'RT', 'Stage', 'Turn ↑'. */
  text: string;
  /** The control on the glass, so that it can be lit up; 'sheet' for what lies in the list. Null for keys and pad. */
  slot: string | null;
  /** It has to be held. */
  hold: boolean;
}

export interface Labels {
  /**
   * `what`: an act of the scheme ('stage', 'view.map', 'use'), a choice of a ring ('holdMode:1'), or a channel, with its way
   * where one is meant ('throttle+', 'pitch-', 'buttons.jump'). Null: this scheme has no such thing now, or the device cannot do it.
   */
  of(what: string): PressLabel | null;
  /** The text alone, '' for none. */
  text(what: string): string;
}

const CAPS: Readonly<Record<string, string>> = {
  CapsLock: 'Caps Lock',
  ShiftLeft: 'Left Shift',
  ShiftRight: 'Right Shift',
  Period: '.',
  Comma: ',',
  Slash: '/',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backquote: '`',
  Quote: "'",
  Semicolon: ';',
  Backslash: '\\',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  PageUp: 'Page Up',
  PageDown: 'Page Down',
  NumpadAdd: 'Num +',
  NumpadSubtract: 'Num −',
  NumpadEnter: 'Num Enter',
  Escape: 'Esc',
};

/** The words on a key, from its `KeyboardEvent.code`. */
export const keyCap = (code: string): string => CAPS[code] ?? code.replace(/^(Key|Digit)(?=.$)/, '').replace(/^Numpad(?=\d$)/, 'Num ');

const PRINTS: Readonly<Record<PadFamily, Partial<Record<PadButton, string>>>> = {
  xbox: { south: 'A', east: 'B', west: 'X', north: 'Y', leftBumper: 'LB', rightBumper: 'RB', leftTrigger: 'LT', rightTrigger: 'RT', select: 'View', start: 'Menu' },
  playstation: { south: 'Cross', east: 'Circle', west: 'Square', north: 'Triangle', leftBumper: 'L1', rightBumper: 'R1', leftTrigger: 'L2', rightTrigger: 'R2', select: 'Create', start: 'Options' },
  nintendo: { south: 'B', east: 'A', west: 'Y', north: 'X', leftBumper: 'L', rightBumper: 'R', leftTrigger: 'ZL', rightTrigger: 'ZR', select: '−', start: '+' },
};
const SAME_ON_ALL: Partial<Record<PadButton, string>> = { leftStickClick: 'Left stick click', rightStickClick: 'Right stick click', dpadUp: 'D-pad ↑', dpadDown: 'D-pad ↓', dpadLeft: 'D-pad ←', dpadRight: 'D-pad →' };

export const padPrint = (button: PadButton, family: PadFamily): string => PRINTS[family][button] ?? SAME_ON_ALL[button] ?? button;

const arrow = (level: boolean, way: number): string => (way === 0 ? '' : level ? (way > 0 ? ' →' : ' ←') : way > 0 ? ' ↑' : ' ↓');

export function createLabels(hands: Hands, pad?: Pad): Labels {
  const family = (): PadFamily => pad?.family ?? 'xbox';
  const wordOf = (mode: SchemeMode, slot: string): string | null => mode.surfaces.find((s) => s.slot === slot)?.label || mode.acts.find((a) => a.touch === slot)?.label || null;

  const ofAct = (mode: SchemeMode, a: BoundAct, device: Device, choice: string | null): PressLabel | null => {
    if (a.show && !hands.now.has(a.show)) return null;
    const held = a.on === 'hold';
    if (device === 'keys') {
      const code = choice === null ? a.key : a.ring.find(([, value]) => String(value) === choice)?.[0];
      return code ? { device, text: keyCap(code), slot: null, hold: held } : null;
    }
    if (device === 'pad') return a.pad ? { device, text: padPrint(a.pad, family()), slot: null, hold: held || a.padHeld } : null;
    if (!a.touch) return null;
    const [slot, part] = a.touch.split('.');
    // (In another mode the same lever may move something else.)
    if (part !== undefined && !mode.binds.some((b) => a.act.startsWith(`set:${b.channel}=`) && b.touch.some((t) => t.slot === slot))) return null;
    let text = a.touch === 'sheet' ? a.label : (wordOf(mode, slot!) ?? a.label);
    if (choice !== null) text = a.ring.find(([, value]) => String(value) === choice)?.[2] ?? text;
    // The end of a lever is that lever, pulled there.
    if (part === 'top' || part === 'bottom') text += arrow(false, part === 'top' ? 1 : -1);
    return { device, text, slot: slot!, hold: held };
  };

  const ofChannel = (mode: SchemeMode, b: BoundChannel, device: Device, way: number): PressLabel | null => {
    if (device === 'keys') {
      const codes = b.keys.filter(([, value]) => way === 0 || Math.sign(value) === way).map(([code]) => keyCap(code));
      if (codes.length === 0) return b.look ? { device, text: 'Mouse', slot: null, hold: false } : null;
      return { device, text: way === 0 && b.flag === null ? codes.join(' ') : codes[0]!, slot: null, hold: false };
    }
    if (device === 'pad') {
      if (!b.pad) return null;
      const pair = b.pad === 'triggers' ? (['leftTrigger', 'rightTrigger'] as const) : b.pad === 'bumpers' ? (['leftBumper', 'rightBumper'] as const) : null;
      if (pair) return { device, text: way === 0 ? pair.map((p) => padPrint(p, family())).join(' ') : padPrint(pair[way > 0 ? 1 : 0], family()), slot: null, hold: false };
      const stick = /^(left|right)([XY])$/.exec(b.pad);
      return { device, text: stick ? `${stick[1] === 'left' ? 'Left' : 'Right'} stick${arrow(stick[2] === 'X', way)}` : padPrint(b.pad as PadButton, family()), slot: null, hold: false };
    }
    const code = b.touch[0];
    if (!code) return null;
    if (code.slot === 'look') return { device, text: 'Drag', slot: null, hold: false };
    // Two buttons against each other: the one that goes this way.
    const slot = code.against !== null && way < 0 ? code.against : code.slot;
    const surface = mode.surfaces.find((s) => s.slot === slot);
    const button = code.against !== null || surface?.kind === 'button' || !surface;
    const level = code.part === 'x' || code.part === 'slide' || code.part === 'twist' || surface?.kind === 'slider';
    return { device, text: `${wordOf(mode, slot) ?? ''}${button && code.part === null ? '' : arrow(level, way)}`.trim(), slot, hold: false };
  };

  const of = (what: string): PressLabel | null => {
    const { mode, device } = hands.now;
    if (!mode) return null;
    const [name, choice] = what.split(':');
    const act = mode.acts.find((a) => a.act === what) ?? mode.acts.find((a) => a.act === `ring:${name}`);
    if (act) return ofAct(mode, act, device, act.act === what ? null : (choice ?? null));
    const way = what.endsWith('+') ? 1 : what.endsWith('-') ? -1 : 0;
    const id = way === 0 ? what : what.slice(0, -1);
    const bind = mode.binds.find((b) => (b.flag === null ? b.channel : `${b.channel}.${b.flag}`) === id);
    return bind ? ofChannel(mode, bind, device, way) : null;
  };
  return { of, text: (what) => of(what)?.text ?? '' };
}
