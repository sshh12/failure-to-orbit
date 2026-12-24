/**
 * The mouse (and a pen): where the pointer is, how far it went and what was clicked since the last frame, for the camera and
 * the map. Taken by the page (pointer lock) it has no place, only movement.
 */
import type { PointerState } from '@/core/contracts/controls';

export interface MouseTake {
  pointer: PointerState;
  /** The page has taken it: every movement is a look, with no button held. */
  captured: boolean;
  /** Something was done with it. */
  used: boolean;
}

export interface Mouse {
  /** Moved by (dx, dy) to (x, y), CSS px from the scene's corner. */
  move(x: number, y: number, dx: number, dy: number, overUi: boolean): void;
  /** Bits of the buttons that are down now: 1 primary, 2 secondary, 4 middle. */
  buttons(mask: number, overUi: boolean): void;
  doubleClick(): void;
  /** +1 away from the user. Only the sign counts: the size depends on the device. */
  wheel(sign: number): void;
  modifiers(shift: boolean, ctrl: boolean, alt: boolean): void;
  capture(on: boolean): void;
  readonly captured: boolean;
  loseAll(): void;
  take(): MouseTake;
}

export function createMouse(): Mouse {
  let x = 0;
  let y = 0;
  let dx = 0;
  let dy = 0;
  let held = 0;
  let wheel = 0;
  // A drag belongs to where it began, wherever it goes and in whatever frame it goes there: `overUi` is where the press was
  // until the frame that tells of its release, `under` is what lies below the pointer.
  let overUi = false;
  let under = false;
  let captured = false;
  let used = false;
  let mods = { shift: false, ctrl: false, alt: false };
  // A fast double click puts two presses into one frame. They are told in two frames, so that every click has its own edge.
  let presses = 0;
  let releases = 0;
  let double = false;
  return {
    move(px, py, mx, my, ui) {
      x = px;
      y = py;
      dx += mx;
      dy += my;
      under = ui;
      if (held === 0 && releases === 0) overUi = ui;
      if (mx !== 0 || my !== 0) used = true;
    },
    buttons(mask, ui) {
      if (mask === held) return;
      under = ui;
      if (held === 0) overUi = ui;
      used = true;
      if ((mask & 1) !== 0 && (held & 1) === 0) presses++;
      if ((mask & 1) === 0 && (held & 1) !== 0) releases++;
      held = mask;
    },
    doubleClick() {
      double = true;
    },
    wheel(sign) {
      wheel += Math.sign(sign);
      used = true;
    },
    modifiers(shift, ctrl, alt) {
      mods = { shift, ctrl, alt };
    },
    capture(on) {
      captured = on;
    },
    get captured() {
      return captured;
    },
    loseAll() {
      if ((held & 1) !== 0) releases++;
      held = 0;
      mods = { shift: false, ctrl: false, alt: false };
    },
    take() {
      const pressed = presses > 0;
      if (pressed) presses--;
      const released = releases > presses;
      if (released) releases--;
      const doubleClick = double && presses === 0;
      if (doubleClick) double = false;
      const out: MouseTake = { pointer: { x, y, dx, dy, buttons: held, pressed, released, doubleClick, wheel, ...mods, overUi }, captured, used };
      dx = 0;
      dy = 0;
      wheel = 0;
      used = false;
      if (held === 0 && releases === 0) overUi = under;
      return out;
    },
  };
}

export interface MouseOptions {
  /** Asked at a click on the scene and once a frame (`poll`): may the page take the mouse now? */
  wantsCapture?: () => boolean;
}

/** Feeds the mouse from the page. `poll` once a frame gives the mouse back when nothing wants it any more. */
export function listenMouse(mouse: Mouse, scene: HTMLElement, opts: MouseOptions = {}): { poll(): void; dispose(): void } {
  const stop = new AbortController();
  const on = { signal: stop.signal };
  let left = 0;
  let top = 0;
  const measure = (): void => {
    const r = scene.getBoundingClientRect();
    left = r.left;
    top = r.top;
  };
  measure();
  const sized = new ResizeObserver(measure);
  sized.observe(scene);
  const overUi = (target: EventTarget | null): boolean => target instanceof Element && target !== scene && !scene.contains(target);
  const wants = opts.wantsCapture ?? ((): boolean => false);
  const locked = (): boolean => document.pointerLockElement === scene;
  const take = (): void => {
    // Without the system's own acceleration a hand's way is always the same turn; not every system can.
    const plain = (): unknown => scene.requestPointerLock();
    const raw = scene.requestPointerLock({ unadjustedMovement: true } as PointerLockOptions) as Promise<void> | undefined;
    void raw?.catch(() => Promise.resolve(plain()).catch(() => undefined));
  };
  const hear = (e: PointerEvent): void => {
    if (e.pointerType === 'touch') return;
    mouse.modifiers(e.shiftKey, e.ctrlKey, e.altKey);
    if (e.type === 'pointermove') mouse.move(e.clientX - left, e.clientY - top, e.movementX, e.movementY, overUi(e.target));
    // (A second button pressed while one is held arrives as a movement.)
    mouse.buttons(e.buttons, overUi(e.target));
  };
  window.addEventListener(
    'pointerdown',
    (e) => {
      if (e.pointerType === 'touch') return;
      measure();
      hear(e);
      if (e.target !== scene) return;
      scene.focus({ preventScroll: true });
      if (wants() && !locked()) return take();
      try {
        scene.setPointerCapture(e.pointerId);
      } catch {
        // Only a help for drags that leave the window.
      }
    },
    on,
  );
  for (const type of ['pointermove', 'pointerup', 'pointercancel'] as const) window.addEventListener(type, hear, on);
  window.addEventListener('dblclick', (e) => void (e.button === 0 && mouse.doubleClick()), on);
  window.addEventListener(
    'wheel',
    (e) => {
      // A panel scrolls its own list. With Control held the browser would zoom the page, there too.
      const ui = overUi(e.target);
      if (!ui || e.ctrlKey) e.preventDefault();
      if (ui) return;
      mouse.modifiers(e.shiftKey, e.ctrlKey, e.altKey);
      mouse.wheel(-e.deltaY);
    },
    { ...on, passive: false },
  );
  scene.addEventListener('contextmenu', (e) => e.preventDefault(), on);
  window.addEventListener('blur', () => mouse.loseAll(), on);
  document.addEventListener('pointerlockchange', () => mouse.capture(locked()), on);
  const poll = (): void => {
    if (locked() && !wants()) document.exitPointerLock();
  };
  return {
    poll,
    dispose() {
      if (locked()) document.exitPointerLock();
      stop.abort();
      sized.disconnect();
      mouse.loseAll();
    },
  };
}
