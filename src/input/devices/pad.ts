/**
 * A game pad with the standard mapping, read once a frame. Buttons are named by their place, so one scheme serves every make;
 * only the labels know what is printed on them. Of several pads the one in use counts.
 */
import type { PadButton } from '@/core/contracts/control';
import { follow, shapeStick, type Edge } from './signals';

/** The part of the browser's `Gamepad` that is read. */
export interface PadReading {
  readonly index: number;
  readonly id: string;
  readonly connected: boolean;
  readonly mapping: string;
  readonly axes: readonly number[];
  readonly buttons: readonly { readonly pressed: boolean; readonly value: number }[];
}

export type PadStick = 'leftX' | 'leftY' | 'rightX' | 'rightY';
export type PadFamily = 'xbox' | 'playstation' | 'nintendo';

export interface Pad {
  readonly family: PadFamily;
  readonly held: ReadonlySet<PadButton>;
  /** -1..1, right and up. */
  readonly sticks: Readonly<Record<PadStick, number>>;
  /** 0..1. */
  readonly triggers: { readonly left: number; readonly right: number };
  read(pads: readonly (PadReading | null)[]): void;
  /** Changes of its buttons since the last call. */
  take(): Edge[];
}

/** In the order of the standard mapping. */
const BUTTONS: readonly PadButton[] = ['south', 'east', 'west', 'north', 'leftBumper', 'rightBumper', 'leftTrigger', 'rightTrigger', 'select', 'start', 'leftStickClick', 'rightStickClick', 'dpadUp', 'dpadDown', 'dpadLeft', 'dpadRight'];

const DEAD = 0.12;
/** Few sticks and triggers reach the end of their scale. */
const FULL = 0.96;
/** A worn stick trembles by about this much of its way. */
const PLAY = 0.012;

export const familyOf = (id: string): PadFamily => (/054c|sony|playstation|dualsense|dualshock/i.test(id) ? 'playstation' : /057e|nintendo|joy-con|switch/i.test(id) ? 'nintendo' : 'xbox');

export function createPad(): Pad {
  let index = -1;
  let family: PadFamily = 'xbox';
  let edges: Edge[] = [];
  const held = new Set<PadButton>();
  /** Four stick axes, then both triggers. */
  const raw = [0, 0, 0, 0, 0, 0];
  const sticks = { leftX: 0, leftY: 0, rightX: 0, rightY: 0 };
  const triggers = { left: 0, right: 0 };

  const lose = (): void => {
    for (const code of held) edges.push({ code, to: 'lost' });
    held.clear();
    raw.fill(0);
    sticks.leftX = sticks.leftY = sticks.rightX = sticks.rightY = triggers.left = triggers.right = 0;
    index = -1;
  };
  const busy = (p: PadReading): boolean => p.buttons.some((b) => b.pressed) || p.axes.slice(0, 4).some((a) => Math.abs(a) > 0.5);
  const trigger = (value: number): number => Math.min(1, Math.max(0, (value - 0.05) / (FULL - 0.05)));

  return {
    get family() {
      return family;
    },
    held,
    sticks,
    triggers,
    read(pads) {
      const usable = pads.filter((p): p is PadReading => p !== null && p.connected && p.mapping === 'standard');
      let mine = usable.find((p) => p.index === index);
      if (!mine || !busy(mine)) {
        const other = usable.find((p) => p !== mine && busy(p)) ?? (mine ? undefined : usable[0]);
        if (other || !mine) {
          lose();
          mine = other;
        }
      }
      if (!mine) return;
      index = mine.index;
      family = familyOf(mine.id);
      for (let i = 0; i < 6; i++) raw[i] = follow(raw[i]!, (i < 4 ? mine.axes[i] : mine.buttons[i + 2]?.value) ?? 0, PLAY);
      // The browser counts down as positive; here up is.
      const l = shapeStick(raw[0]!, -raw[1]!, DEAD, FULL);
      const r = shapeStick(raw[2]!, -raw[3]!, DEAD, FULL);
      sticks.leftX = l.x;
      sticks.leftY = l.y;
      sticks.rightX = r.x;
      sticks.rightY = r.y;
      triggers.left = trigger(raw[4]!);
      triggers.right = trigger(raw[5]!);
      BUTTONS.forEach((code, i) => {
        const b = mine.buttons[i];
        const was = held.has(code);
        // A trigger is a button as well, with some play between down and up.
        const is = i === 6 || i === 7 ? (b?.value ?? 0) > (was ? 0.3 : 0.5) : (b?.pressed ?? false);
        if (is === was) return;
        if (is) held.add(code);
        else held.delete(code);
        edges.push({ code, to: is ? 'down' : 'up' });
      });
    },
    take() {
      const out = edges;
      edges = [];
      return out;
    },
  };
}

/** What the browser has of pads now. Never throws: a page inside a frame may be refused them. */
export function padsOfPage(): readonly (PadReading | null)[] {
  try {
    return navigator.getGamepads?.() ?? [];
  } catch {
    return [];
  }
}
