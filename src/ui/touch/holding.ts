/**
 * How the page is held: on a desk, with a mouse or keys, or in the hands, with fingers; then also what of the screen is
 * usable and how large the player has set their text. A screen whose main pointer is a finger is always held in the hands,
 * with a keyboard beside it too; a laptop with a touch screen is what it was last worked with.
 */
import type { ThumbScreen } from '@/core/defs/controlsSlots';
import { el } from '../hud/dom';

export interface Held {
  screen: ThumbScreen;
  /** 1 to 2. */
  text: number;
}

export interface Holding {
  /** Null: on a desk. */
  readonly now: Held | null;
  /** Looks again if anything has changed since; true when `now` is another. */
  look(): boolean;
  dispose(): void;
}

/** The size of body text a browser starts with, and the one a phone gives its own body style. */
const PLAIN = { root: 16, body: 17 };

export function createHolding(host: HTMLElement, win: Window = window): Holding {
  const doc = win.document;
  const fingers = win.matchMedia('(pointer: coarse)');
  const stop = new AbortController();
  const on = { signal: stop.signal };
  let byHand = fingers.matches;
  let stale = true;
  let now: Held | null = null;
  const again = (): void => void (stale = true);
  const use = (hand: boolean): void => {
    if (hand === byHand) return;
    byHand = hand;
    stale = true;
  };
  win.addEventListener('resize', again, on);
  win.addEventListener('orientationchange', again, on);
  fingers.addEventListener('change', () => use(fingers.matches), on);
  win.addEventListener('pointerdown', (e) => !fingers.matches && use((e as PointerEvent).pointerType === 'touch'), { ...on, capture: true });
  win.addEventListener('keydown', () => !fingers.matches && use(false), on);

  // Notch, corners and home bar, and the two ways a player's own size of text reaches a page.
  const probe = el('div', '', [], { style: 'position:absolute;visibility:hidden;width:0;height:0;pointer-events:none;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)', 'aria-hidden': 'true' });
  const sample = el('div', '', [], { style: 'position:absolute;visibility:hidden;font:-apple-system-body', 'aria-hidden': 'true' });
  host.append(probe, sample);
  const px = (e: Element, name: string): number => Number.parseFloat(win.getComputedStyle(e).getPropertyValue(name)) || 0;
  const apple = typeof CSS !== 'undefined' && CSS.supports('font', '-apple-system-body');

  return {
    get now() {
      return now;
    },
    look() {
      if (!stale) return false;
      stale = false;
      const before = JSON.stringify(now);
      if (!byHand) now = null;
      else {
        const text = Math.max(px(doc.documentElement, 'font-size') / PLAIN.root, apple ? px(sample, 'font-size') / PLAIN.body : 1);
        now = {
          screen: { width: host.clientWidth, height: host.clientHeight, left: px(probe, 'padding-left'), right: px(probe, 'padding-right'), top: px(probe, 'padding-top'), bottom: px(probe, 'padding-bottom') },
          text: Math.max(1, Math.min(2, text)),
        };
      }
      return JSON.stringify(now) !== before;
    },
    dispose() {
      stop.abort();
      probe.remove();
      sample.remove();
    },
  };
}
