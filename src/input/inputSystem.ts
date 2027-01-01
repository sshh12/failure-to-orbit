/**
 * The page's input: keys, mouse, pad and fingers on the scene, heard by the one pair of hands (inputCore.ts).
 *
 *   const input = createInputSystem(canvas, { scheme });
 *   every frame:  const frame = input.sample(now, seat);
 *
 * - Keys by `event.code`, so they are the same on every layout. Which of them are the game's the place says that the hands are
 *   at; a chord of the browser (reload, find, zoom, a new tab) and a text field keep theirs (devices/keyboard.ts).
 * - In the menu and the transit the keys belong to the shell, which reads them through its own tables (contexts.ts).
 * - Keyboard capture (fullscreen + `navigator.keyboard.lock()`) is the player's choice: the page starts windowed and
 *   uncaptured, and the HUD's capture control asks for it; Esc leaves it. Only an app that opts in with `captureKeyboard`
 *   has the first real gesture ask. A refusal is never an error.
 */
import type { ControlNames, PageAction } from './bindings';
import type { InputContextName } from './contexts';
import { isTextField, listenKeyboard } from './devices/keyboard';
import { listenMouse } from './devices/mouse';
import { padsOfPage } from './devices/pad';
import { listenTouch, type Touch } from './devices/touch';
import type { Hands } from './hands';
import { createInputCore, type FlightInputFrame, type HandSeat } from './inputCore';
import { createKeyboardCapture } from './keyboardCapture';
import type { Scheme } from './schemes';

export interface InputSystemOptions {
  /** What the keys are called by before anybody sits anywhere. */
  scheme: Scheme;
  /** Ask for fullscreen + keyboard lock on the first real gesture (default false). */
  captureKeyboard?: boolean;
}

export interface InputSystem {
  readonly hands: Hands;
  /** The fingers: whoever draws controls on the glass lays them out here. */
  readonly touch: Touch;
  /** What the player presses for something, by the scheme of the place they are at. */
  readonly names: ControlNames;
  /** True while fullscreen keyboard lock is active. */
  readonly keyboardLocked: boolean;
  /** True while the page is fullscreen (the capture is on, whether or not the browser granted the lock). */
  readonly fullscreen: boolean;
  /** What was done since the last frame. `now`: s of any steady clock. */
  sample(now: number, seat: HandSeat): FlightInputFrame;
  /** An action of a control on the page (a HUD button); it is in the next frame. */
  trigger(action: PageAction): void;
  /** Ask for fullscreen + keyboard lock (call from a click handler: needs user activation). Never rejects. */
  requestKeyboardCapture(): Promise<boolean>;
  /** Leave fullscreen and release the keyboard lock (the capture control's second click). Never throws. */
  releaseKeyboardCapture(): void;
  /** Listen for keyboard-lock and fullscreen changes; returns an unsubscribe function. */
  onKeyboardLockChange(listener: (locked: boolean, fullscreen: boolean) => void): () => void;
  /** Codes of the keys that are down (diagnostics, tests). */
  heldCodes(): string[];
  /** Whose the keys are (contexts.ts). Nothing that is held across a switch reaches the next one. */
  readonly context: InputContextName;
  setContext(context: InputContextName): void;
  dispose(): void;
}

export function createInputSystem(canvas: HTMLElement, opts: InputSystemOptions): InputSystem {
  const core = createInputCore(opts.scheme);
  const changed = new Set<(locked: boolean, fullscreen: boolean) => void>();
  const capture = createKeyboardCapture(
    () => document.documentElement,
    (locked, fullscreen) => {
      for (const l of changed) l(locked, fullscreen);
    },
  );
  let context: InputContextName = 'flight';
  let asks = opts.captureKeyboard ?? false;
  let disposed = false;

  const mouse = listenMouse(core.mouse, canvas, { wantsCapture: () => context === 'flight' && core.hands.wantsCapture });
  const unlisten = [listenKeyboard(core.keyboard), listenTouch(core.touch, canvas)];
  const stop = new AbortController();
  const on = { signal: stop.signal };
  const gesture = (e: Event): void => {
    if (!asks || !e.isTrusted || (e as KeyboardEvent).code === 'Escape') return;
    asks = false;
    void capture.request();
  };
  window.addEventListener('keydown', gesture, on);
  window.addEventListener('pointerdown', gesture, on);
  // A drag with the right button over a panel is no question for the browser's own menu.
  window.addEventListener('contextmenu', (e) => void (!isTextField(e.target) && e.preventDefault()), on);

  return {
    hands: core.hands,
    touch: core.touch,
    names: core.names,
    get keyboardLocked() {
      return capture.locked;
    },
    get fullscreen() {
      return capture.fullscreen;
    },
    sample(now, seat) {
      core.pad.read(padsOfPage());
      const frame = core.sample(now, seat);
      mouse.poll();
      return frame;
    },
    trigger: core.trigger,
    requestKeyboardCapture() {
      asks = false;
      return capture.request();
    },
    releaseKeyboardCapture() {
      asks = false;
      capture.release();
    },
    onKeyboardLockChange(listener) {
      changed.add(listener);
      return () => changed.delete(listener);
    },
    heldCodes: () => [...core.keyboard.held],
    get context() {
      return context;
    },
    setContext(next) {
      context = next;
      core.setShut(next !== 'flight');
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stop.abort();
      for (const end of unlisten) end();
      mouse.dispose();
      capture.dispose();
      changed.clear();
    },
  };
}
