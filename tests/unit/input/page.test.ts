/** The page's own events reach the devices and nobody else's are taken: the menu, a text field, the browser's chords, a panel. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listenKeyboard } from '@/input/devices/keyboard';
import { listenMouse } from '@/input/devices/mouse';
import { listenTouch } from '@/input/devices/touch';
import { Player } from './player';

class Box extends EventTarget {
  isContentEditable = false;
  style = { touchAction: '' };
  constructor(
    readonly tagName = 'DIV',
    readonly type = '',
  ) {
    super();
  }
  contains(other: unknown): boolean {
    return other === this;
  }
  getBoundingClientRect(): object {
    return { left: 10, top: 20 };
  }
  focus(): void {}
  setPointerCapture(): void {}
  requestPointerLock(): Promise<void> {
    page.pointerLockElement = this;
    page.dispatchEvent(new Event('pointerlockchange'));
    return Promise.resolve();
  }
}
class Page extends EventTarget {
  visibilityState = 'visible';
  fullscreenElement: unknown = null;
  pointerLockElement: unknown = null;
  exitPointerLock(): void {
    this.pointerLockElement = null;
    this.dispatchEvent(new Event('pointerlockchange'));
  }
}
let win: EventTarget;
let page: Page;
let scene: Box;
let off: (() => void)[] = [];

/** Sends an event as the browser would: to its target, then to the window. True when the game took it. */
function send(type: string, fields: Record<string, unknown>, target: EventTarget = scene): boolean {
  const e = new Event(type, { cancelable: true });
  for (const [k, v] of Object.entries({ shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, target, ...fields })) Object.defineProperty(e, k, { value: v });
  target.dispatchEvent(e);
  // (An event is dispatched once; the window hears a copy that hands its cancelling back.)
  const up = new Event(type, { cancelable: true });
  for (const [k, v] of Object.entries({ shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, target, ...fields })) Object.defineProperty(up, k, { value: v });
  if (target !== win) win.dispatchEvent(up);
  return e.defaultPrevented || up.defaultPrevented;
}
const key = (code: string, fields: Record<string, unknown> = {}, target?: EventTarget): boolean => send('keydown', { code, repeat: false, isComposing: false, ...fields }, target);

beforeEach(() => {
  win = new EventTarget();
  page = new Page();
  scene = new Box('CANVAS');
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', page);
  vi.stubGlobal('HTMLElement', Box);
  vi.stubGlobal('Element', Box);
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    disconnect(): void {}
  });
});
afterEach(() => {
  for (const stop of off) stop();
  off = [];
  vi.unstubAllGlobals();
});

describe('keys of the page', () => {
  it('the menu keeps its keys, and Enter still down when the flight begins does nothing there', () => {
    const p = new Player();
    off.push(listenKeyboard(p.keyboard));
    p.wait(0.1);
    for (const code of ['ArrowDown', 'KeyW', 'Space', 'Escape', 'Enter']) expect(key(code), code).toBe(false);
    p.go('rocket').wait(1.1);
    key('Space', { repeat: true });
    p.wait(0.1);
    send('keyup', { code: 'Space' });
    p.wait(0.1);
    expect(p.fired()).toEqual([]);
    expect(key('Space')).toBe(true);
    expect(key('Escape')).toBe(true);
    p.wait(0.1);
    expect(p.fired()).toEqual(['stage']);
    expect(p.page).toEqual(['view.menu']);
    // The menu is up: its keys are its own again, and the key held in flight turns nothing.
    key('KeyW');
    p.wait(0.1);
    const flight = p.place;
    p.place = null;
    p.wait(0.1);
    expect(p.frame.values).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(key('ArrowUp')).toBe(false);
    p.place = flight;
    p.wait(0.1);
    expect(p.value('pitch')).toBe(0);
  });

  it('leaves the browser its chords and a text field its letters', () => {
    const p = new Player().go('rocket');
    off.push(listenKeyboard(p.keyboard));
    expect(key('KeyR', { ctrlKey: true })).toBe(false);
    expect(key('KeyW', { metaKey: true })).toBe(false);
    expect(key('KeyW', { altKey: true })).toBe(false);
    expect(key('KeyW', {}, new Box('INPUT', 'text'))).toBe(false);
    expect(key('F5')).toBe(false);
    p.wait(0.1);
    expect(p.frame.values.every((v) => v === 0)).toBe(true);
    expect(key('KeyW', { shiftKey: true })).toBe(true);
  });

  it('Command on a Mac lets go of every key, as no release is told while it is down', () => {
    const p = new Player().go('rocket');
    off.push(listenKeyboard(p.keyboard));
    key('KeyW');
    p.wait(0.1);
    expect(p.value('pitch')).toBe(-1);
    expect(key('MetaLeft', { metaKey: true })).toBe(false);
    send('keyup', { code: 'MetaLeft' });
    p.wait(0.1);
    expect(p.value('pitch')).toBe(0);
  });

  it('leaving the page lets go of the stick at once and keeps the throttle; coming back begins from rest', () => {
    const p = new Player().go('jeep');
    off.push(listenKeyboard(p.keyboard));
    key('KeyD');
    p.wait(1);
    expect(p.value('steer')).toBe(1);
    win.dispatchEvent(new Event('blur'));
    p.wait(1 / 60);
    expect(p.value('steer')).toBe(0);
    key('KeyD');
    p.wait(1);
    // For a page that is hidden and draws no further frame.
    expect(p.hands.letGo()).toEqual([0, 0, 0]);
    p.wait(0.1);
    expect(p.value('steer')).toBe(0);
  });
});

describe('fingers and mouse of the page', () => {
  it('a finger on the scene is heard from its corner, one on a panel is not, one taken away fires nothing', () => {
    const p = new Player('touch').go('rocket').wait(1.1);
    off.push(listenTouch(p.touch, scene as unknown as HTMLElement));
    expect(scene.style.touchAction).toBe('none');
    const at = (x: number, y: number, id: number): object => ({ pointerType: 'touch', pointerId: id, clientX: x + 10, clientY: y + 20 });
    send('pointerdown', at(187, 268, 1) as Record<string, unknown>);
    send('pointermove', at(240, 268, 1) as Record<string, unknown>);
    send('pointerdown', at(667, 310, 2) as Record<string, unknown>, new Box());
    p.wait(0.1);
    expect(p.value('yaw')).toBeGreaterThan(0.7);
    expect(p.touch.fingers).toBe(1);
    send('pointerdown', at(667, 310, 3) as Record<string, unknown>);
    send('pointercancel', at(667, 310, 3) as Record<string, unknown>);
    send('pointercancel', at(240, 268, 1) as Record<string, unknown>);
    p.wait(0.1);
    expect(p.value('yaw')).toBe(0);
    expect(p.fired()).toEqual([]);
  });

  it('a click takes the mouse for walking, and a jeep gives it back', () => {
    const p = new Player().go('body');
    const mouse = listenMouse(p.mouse, scene as unknown as HTMLElement, { wantsCapture: () => p.hands.wantsCapture });
    off.push(mouse.dispose);
    const at = { pointerType: 'mouse', pointerId: 1, clientX: 110, clientY: 120, movementX: 0, movementY: 0 };
    send('pointerdown', { ...at, buttons: 1 });
    expect(page.pointerLockElement).toBe(scene);
    send('pointerup', { ...at, buttons: 0 });
    send('pointermove', { ...at, movementX: 100, buttons: 0 });
    p.wait(1 / 60);
    expect(p.value('turn')).toBeGreaterThan(2000);
    p.go('jeep');
    mouse.poll();
    expect(page.pointerLockElement).toBeNull();
    // The wheel over a panel is the panel's.
    expect(send('wheel', { deltaY: 100 }, new Box())).toBe(false);
    expect(send('wheel', { deltaY: 100 })).toBe(true);
    p.wait(1 / 60);
    expect(p.frame.look.zoom).toBeCloseTo(1.18, 5);
  });
});
