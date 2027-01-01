/** The whole game on a page without a browser (headlessGame.ts), held in the hands: fingers that come down on what is drawn on the glass. */
import { vi } from 'vitest';
import { createGame, SLOTS, type Game } from '@/app/game';
import type { DefLibrary } from '@/core/contracts/defs';
import { gameDeps, type HeadlessGame } from './headlessGame';
import { openPage, type Box as Element, type HeadlessPage } from './headlessPage';

/** Said of keys and a mouse, which a phone has not. */
export const KEYS = /\b(?:keys?|keyboard|click\w*|press(?:es|ed)?|mouse|wheel|Shift|Ctrl|Esc|Space|F\d{1,2})\b/i;

/** Two hands on the glass. */
export class Thumbs {
  constructor(
    readonly page: HeadlessPage,
    readonly game: Game,
  ) {}
  private at = new Map<number, { x: number; y: number }>();
  get glass(): Element {
    return this.page.uiRoot.querySelector('.glass')!;
  }
  /** The middle of a control where it is drawn. */
  control(slot: string): { x: number; y: number } | null {
    const e = this.glass.querySelector(`[data-slot="${slot}"]`);
    if (!e) return null;
    const [, x, y] = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(e.style['transform']!)!;
    return { x: Number(x) + Number.parseFloat(e.style['width']!) / 2, y: Number(y) + Number.parseFloat(e.style['height']!) / 2 };
  }
  has(slot: string, cls: string): boolean {
    return this.glass.querySelector(`[data-slot="${slot}"]`)!.classList.contains(cls);
  }
  private send(type: string, id: number, over: Element = this.glass): void {
    const { x, y } = this.at.get(id)!;
    this.page.send(over, type, { pointerType: 'touch', pointerId: id, clientX: x, clientY: y, movementX: 0, movementY: 0, buttons: type === 'pointerup' ? 0 : 1, button: 0, timeStamp: this.page.now(), shiftKey: false, ctrlKey: false, altKey: false, metaKey: false });
  }
  down(id: number, on: string | { x: number; y: number }): this {
    const p = typeof on === 'string' ? this.control(on) : on;
    if (!p) throw new Error(`there is no "${String(on)}" on the glass`);
    this.at.set(id, { ...p });
    this.send('pointerdown', id);
    return this;
  }
  by(id: number, dx: number, dy: number): this {
    const p = this.at.get(id)!;
    this.at.set(id, { x: p.x + dx, y: p.y + dy });
    this.send('pointermove', id);
    return this;
  }
  moveTo(id: number, p: { x: number; y: number }): this {
    this.at.set(id, { ...p });
    this.send('pointermove', id);
    return this;
  }
  up(id: number, type = 'pointerup'): this {
    this.send(type, id);
    this.at.delete(id);
    return this;
  }
  async tap(on: string | { x: number; y: number }, id = 9): Promise<void> {
    this.down(id, on);
    await this.page.frames(4);
    this.up(id);
    await this.page.frames(4);
  }
  /** A press on something the page itself draws. */
  async press(e: Element | null): Promise<void> {
    e!.click();
    await this.page.frames(4);
  }
  sheet(act: string): Element | null {
    return this.page.uiRoot.querySelector(`.ph-act[data-act="${act}"]`);
  }
  get readouts() {
    return this.game.snapshot().readouts;
  }
}

/** The game at `query` on a screen that fingers work, played until its picture stands. The test mocks the ground. */
export async function openInHands(defs: DefLibrary, query: string, size = { width: 852, height: 393 }, fingers = true, slots = SLOTS): Promise<{ page: HeadlessPage; h: HeadlessGame; t: Thumbs }> {
  const page = openPage(query, size);
  const media = (q: string): unknown => ({ matches: fingers && q.includes('coarse'), addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('matchMedia', media);
  Object.assign(window, { matchMedia: media });
  const h = await gameDeps(page, defs, query);
  let game: Game | null = null;
  void createGame(h.deps, slots).then((made) => (game = made));
  await page.until(() => game !== null, 100);
  await page.until(() => !game!.loading, 600);
  await page.frames(5);
  return { page, h, t: new Thumbs(page, game!) };
}
