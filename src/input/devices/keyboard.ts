/**
 * The keyboard: which keys are down, by `KeyboardEvent.code`, so it is the same on every layout.
 *
 * A key is the game's only while `wants` says so: the menu and text fields keep theirs, and a chord of the browser (reload,
 * find, a new tab, closing the window) stays the browser's. A key that went down as the game's is the game's until it is let go.
 */
import type { Edge } from './signals';

export interface KeyModifiers {
  shift: boolean;
  ctrl: boolean;
  alt: boolean;
  meta: boolean;
}

export interface Keyboard {
  readonly held: ReadonlySet<string>;
  /** True: the game took it, and the browser must not act on it. */
  down(code: string, repeat: boolean, mods: KeyModifiers): boolean;
  up(code: string): boolean;
  loseAll(): void;
  /** Changes since the last call, in order. */
  take(): Edge[];
}

export function createKeyboard(wants: (code: string) => boolean): Keyboard {
  const held = new Set<string>();
  let edges: Edge[] = [];
  const loseAll = (): void => {
    for (const code of held) edges.push({ code, to: 'lost' });
    held.clear();
  };
  return {
    held,
    down(code, repeat, mods) {
      // A Mac never tells of a key that is let go while Command is down.
      if (mods.meta) loseAll();
      if (held.has(code)) return true;
      if (mods.ctrl || mods.alt || mods.meta || !wants(code)) return false;
      // Down since before the game wanted it: it means something here once it has been let go.
      if (repeat) return true;
      held.add(code);
      edges.push({ code, to: 'down' });
      return true;
    },
    up(code) {
      if (!held.delete(code)) return false;
      edges.push({ code, to: 'up' });
      return true;
    },
    loseAll,
    take() {
      const out = edges;
      edges = [];
      return out;
    },
  };
}

const NOT_TEXT = ['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'image', 'color', 'file'];

/** A field that is typed into: its keys are text. */
export function isTextField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return true;
  return target.tagName === 'INPUT' && !NOT_TEXT.includes((target as HTMLInputElement).type);
}

/** Feeds the keyboard from the page. Leaving the page, fullscreen or the scene for a text field lets go of every key. */
export function listenKeyboard(keyboard: Keyboard): () => void {
  const modifiers = (e: KeyboardEvent): KeyModifiers => ({ shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey, meta: e.metaKey });
  const stop = new AbortController();
  const on = { signal: stop.signal };
  const lose = (): void => keyboard.loseAll();
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.isComposing || isTextField(e.target)) return;
      if (keyboard.down(e.code, e.repeat, modifiers(e))) e.preventDefault();
    },
    on,
  );
  // Heard in a text field too: a key that went down in the scene must not stay down because the focus moved.
  window.addEventListener('keyup', (e) => void (keyboard.up(e.code) && e.preventDefault()), on);
  window.addEventListener('blur', lose, on);
  window.addEventListener('focusin', (e) => void (isTextField(e.target) && lose()), on);
  document.addEventListener('visibilitychange', () => void (document.visibilityState !== 'visible' && lose()), on);
  document.addEventListener('fullscreenchange', () => void (document.fullscreenElement === null && lose()), on);
  return () => {
    stop.abort();
    lose();
  };
}
