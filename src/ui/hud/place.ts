/**
 * What the HUD shows of a place that is no ship: the instruments its scheme names, and below them what Use would do and what
 * to press for it. Plain: three numbers and a line at the foot of the picture. A ship keeps its own instruments and gets the line above them.
 */
import { el, hiddenFlag, TextSlot, ToneSlot } from './dom';
import { readInstruments, type CameraReading, type InstrumentContext, type Shown } from './registry';

/** What Use does here. */
export interface UseView {
  /** The key, null on a screen whose button shows it. */
  key: string | null;
  text: string;
  /** Why it cannot be done just now. */
  blocked: string | null;
  /** It has to be held. */
  hold: boolean;
}

export interface PlaceView {
  /** False: a place without a ship's instruments. */
  craft: boolean;
  /** The instruments, by name. */
  strip: readonly string[];
  use: UseView | null;
  /** Of a camera that flies by itself: how it goes. */
  camera?: CameraReading | null;
}

const READINGS = 3;

export const PLACE_CSS = `
.hud .place { position: absolute; left: 50%; bottom: 18px; transform: translateX(-50%); display: flex; flex-direction: column; align-items: center; gap: 8px; }
/* A ship has its instruments there: the line stands over the speed on them. */
.hud:not(.no-craft):not([data-kind="interior"]) .place { bottom: calc(var(--u) * 29); }
.hud .place .pl-reads { display: flex; gap: 22px; padding: 8px 18px; }
.hud .place .pl-read { display: flex; flex-direction: column; align-items: center; min-width: 84px; }
.hud .place .pl-read .val { font-size: 18px; }
.hud .place .pl-use { padding: 6px 14px; }
.hud .place .pl-use .kbd { margin-right: 8px; }
.hud .place .pl-why { margin-left: 8px; opacity: 0.8; }
.hud.no-craft .lcol > :not(.clock), .hud.no-craft .rcol, .hud.no-craft .bottom, .hud.no-craft .tc .alt { display: none; }
.hud[data-form] .place { display: none; }
`;

export interface PlaceHud {
  readonly root: HTMLElement;
  show(v: PlaceView): void;
  read(c: InstrumentContext): void;
}

export function createPlaceHud(): PlaceHud {
  const reads = Array.from({ length: READINGS }, () => {
    const label = new TextSlot('');
    const value = new TextSlot('');
    const valueEl = el('span', 'val', [value.node]);
    const root = el('div', 'pl-read', [el('span', 'lbl', [label.node]), valueEl]);
    return { root, label, value, tone: new ToneSlot(valueEl), shown: hiddenFlag(root) };
  });
  const readsEl = el('div', 'panel pl-reads', reads.map((r) => r.root), { 'data-testid': 'place-reads' });
  const readsShown = hiddenFlag(readsEl);
  const capEl = el('span', 'pl-key');
  const text = new TextSlot('');
  const why = new TextSlot('');
  const useEl = el('div', 'panel pl-use', [capEl, el('b', '', [text.node]), el('span', 'pl-why', [why.node])], { 'data-testid': 'use-line' });
  const useShown = hiddenFlag(useEl);
  const root = el('div', 'place', [useEl, readsEl]);
  let now: PlaceView = { craft: true, strip: [], use: null };
  let cap: string | null = null;
  readsShown.set(false);
  useShown.set(false);

  return {
    root,
    show(v) {
      now = v;
      readsShown.set(!v.craft && v.strip.length > 0);
      useShown.set(v.use !== null);
      if (!v.use) return;
      if (v.use.key !== cap) {
        cap = v.use.key;
        capEl.replaceChildren(...(cap === null ? [] : [el('span', 'kbd', [cap])]));
      }
      text.set(v.use.hold ? `${v.use.text} (hold)` : v.use.text);
      why.set(v.use.blocked ?? '');
    },
    read(c) {
      if (now.craft) return;
      const shown: Shown[] = readInstruments(now.strip, READINGS, c);
      reads.forEach((r, i) => {
        const x = shown[i];
        r.shown.set(x !== undefined);
        if (!x) return;
        r.label.set(x.label);
        r.value.set(x.value);
        r.tone.set(x.tone);
      });
    },
  };
}
