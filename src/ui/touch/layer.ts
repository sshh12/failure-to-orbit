/**
 * THE GLASS: one clear sheet over the picture and under the panels that takes every finger, with the controls of the seat
 * drawn on it. What the fingers mean is the input's; this draws what it is told and says where things lie.
 *
 * What moves under a thumb (a knob, a lever's mark) moves by a transform; the rest changes when the scheme, the screen or a
 * light does.
 */
import type { ThumbScreen } from '@/core/defs/controlsSlots';
import { classFlag, el, hiddenFlag } from '../hud/dom';
import { drawControl, type Control, type ControlView, type LeverView } from './controls';
import { placeGlass, type Box, type GlassItem, type PlacedItem } from './place';
import { TOUCH_CSS, TOUCH_STYLE_ID } from './styles';

/** A finger on a control, as the input tells it. */
export interface GripView {
  slot: string;
  x: number;
  y: number;
  rim: boolean;
}

export interface RingView {
  slot: string;
  x: number;
  y: number;
  /** The choice the finger is on. */
  at: number | null;
  /** The one that holds now. */
  now: number | null;
  /** Whether each can be had. */
  can: readonly boolean[];
}

export interface GlassView {
  grips: readonly GripView[];
  /** The push of each stick that is held, right and up. */
  pushes: Readonly<Record<string, { x: number; y: number }>>;
  levers: Readonly<Record<string, LeverView>>;
  /** Slots whose thing is on. */
  on: ReadonlySet<string>;
  /** The slot the guide speaks of. */
  lead: string | null;
  /** Which way a lever that springs back is to go, forward 1; 0: nobody says. */
  way: number;
  /** Where a stick that the guide speaks of is to be pushed, right and up; null: nobody says. */
  aim: { x: number; y: number } | null;
  holding: { slot: string; share: number } | null;
  ring: RingView | null;
}

export interface Glass {
  readonly root: HTMLElement;
  /** What stands on the glass now; the same list again changes nothing. */
  lay(items: readonly GlassItem[], on: ThumbScreen, over: Box | null): readonly PlacedItem[];
  readonly placed: readonly PlacedItem[];
  draw(v: GlassView): void;
  setVisible(on: boolean): void;
  /** Without a HUD the strip has no instruments: a button stands in its place. */
  setBare(on: boolean): void;
  dispose(): void;
}

/** Points from the middle of a ring to its words. */
const RING_RADIUS = 92;

export function createGlass(o: { size?: number } = {}): Glass {
  if (!document.getElementById(TOUCH_STYLE_ID)) document.head.append(el('style', '', [TOUCH_CSS], { id: TOUCH_STYLE_ID }));
  const ringEl = el('div', 'g-ring');
  const root = el('div', 'glass', [ringEl], { 'data-testid': 'glass', 'aria-hidden': 'true' });
  const shown = hiddenFlag(root);
  const ringShown = hiddenFlag(ringEl);
  const bare = classFlag(root, 'bare');
  shown.set(false);
  ringShown.set(false);

  let placed: PlacedItem[] = [];
  let laid = '';
  const controls = new Map<string, { sort: string; control: Control }>();
  let screen: ThumbScreen = { width: 1, height: 1, left: 0, right: 0, top: 0, bottom: 0 };
  let picks: HTMLElement[] = [];
  let ringIs = '';

  const drawRing = (r: RingView | null): void => {
    ringShown.set(r !== null);
    if (!r) return;
    const key = `${r.slot}|${r.x.toFixed()}|${r.y.toFixed()}|${r.can.length}`;
    if (key !== ringIs) {
      ringIs = key;
      const names = placed.find((p) => p.slot === r.slot)?.sectors ?? [];
      // Close to an edge the words stand nearer: every one of them is on the glass.
      const reach = Math.max(58, Math.min(RING_RADIUS, r.x - 28, screen.width - r.x - 28, r.y - 24, screen.height - r.y - 24));
      picks = names.map((name, i) => {
        const a = (2 * Math.PI * i) / names.length;
        return el('span', 'g-pick', [name], { style: `left:${(r.x + reach * Math.sin(a)).toFixed(1)}px;top:${(r.y - reach * Math.cos(a)).toFixed(1)}px` });
      });
      ringEl.replaceChildren(...picks);
    }
    picks.forEach((e, i) => {
      const cls = `g-pick${r.can[i] === false ? ' none' : ''}${r.now === i ? ' now' : ''}${r.at === i ? ' at' : ''}`;
      if (e.className !== cls) e.className = cls;
    });
  };

  return {
    root,
    get placed() {
      return placed;
    },
    lay(items, on, over) {
      const key = JSON.stringify([items, on, over]);
      if (key === laid) return placed;
      laid = key;
      screen = on;
      ringIs = '';
      placed = placeGlass(items, on, { size: o.size ?? 1, over });
      const main = placed.find((p) => p.slot === 'main' || p.slot === 'menu');
      root.style.setProperty('--k', String(main ? Math.max(0.86, main.drawn.w / (main.slot === 'main' ? 80 : 44)) : 1));
      for (const [slot, { control }] of controls) {
        if (placed.some((p) => p.slot === slot)) continue;
        control.root.remove();
        controls.delete(slot);
      }
      for (const p of placed) {
        const sort = `${p.kind}|${p.label}|${p.icon}|${p.act}`;
        let have = controls.get(p.slot);
        if (have?.sort !== sort) {
          have?.control.root.remove();
          have = { sort, control: drawControl(p) };
          controls.set(p.slot, have);
          ringEl.before(have.control.root);
        }
        have.control.place(p);
      }
      return placed;
    },
    draw(v) {
      for (const [slot, { control }] of controls) {
        const grip = v.grips.find((g) => g.slot === slot);
        const push = v.pushes[slot];
        const view: ControlView = {
          held: grip !== undefined,
          on: v.on.has(slot),
          lead: v.lead === slot,
          way: v.lead === slot ? v.way : 0,
          aim: v.lead === slot ? v.aim : null,
          holding: v.holding?.slot === slot ? v.holding.share : null,
          lever: v.levers[slot] ?? null,
          stick: grip && push ? { x: grip.x, y: grip.y, toX: push.x, toY: push.y, rim: grip.rim } : null,
        };
        control.draw(view);
      }
      drawRing(v.ring);
    },
    setVisible: (on) => shown.set(on),
    setBare: (on) => bare.set(on),
    dispose: () => root.remove(),
  };
}
